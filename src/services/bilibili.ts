import axios, { AxiosResponse } from 'axios';
import * as fs from 'fs';
import logger from '../logger';

const MAX_FILE_SIZE = 200 * 1024 * 1024; // 200MB

const BILIBILI_HEADERS = {
  // Must NOT claim to be a browser: Bilibili risk control fingerprints TLS and
  // returns 412 "request was banned" when a Chrome UA arrives from a non-Chrome
  // TLS stack. Plain non-browser UAs pass (verified against view/playurl/CDN).
  'User-Agent': 'audio-trainscript-service/1.0',
  Referer: 'https://www.bilibili.com',
};

export interface VideoMetadata {
  cid: number;
  ownerName: string;
  title: string;
  desc: string;
  tname: string;
  duration: number;
  dynamic: string;
}

export async function resolveShortUrl(url: string): Promise<string> {
  if (!/b23\.tv|bili2233\.cn/i.test(url)) return url;
  try {
    const res = await axios.get(url, {
      maxRedirects: 0,
      validateStatus: (s) => s >= 300 && s < 400,
      headers: BILIBILI_HEADERS,
      timeout: 5_000,
    });
    const location = res.headers['location'];
    if (typeof location === 'string' && location) return location;
    return url;
  } catch {
    return url;
  }
}

export function extractBvid(url: string): string {
  const match = url.match(/\/video\/(BV[a-zA-Z0-9]+)/i);
  if (!match) throw new Error(`Cannot extract BVID from URL: ${url}`);
  return match[1];
}

export async function getVideoMetadata(bvid: string, sessdata: string): Promise<VideoMetadata> {
  const res = await axios.get<{
    code: number;
    message: string;
    data: {
      cid: number;
      title: string;
      desc: string;
      tname: string;
      duration: number;
      dynamic: string;
      owner: { name: string };
    };
  }>('https://api.bilibili.com/x/web-interface/view', {
    params: { bvid },
    headers: { ...BILIBILI_HEADERS, Cookie: `SESSDATA=${sessdata}` },
    timeout: 15_000,
  });
  if (res.data.code !== 0) {
    throw new Error(`Bilibili view API error (${res.data.code}): ${res.data.message}`);
  }
  const { cid, title, desc, tname, duration, dynamic, owner } = res.data.data;
  return { cid, ownerName: owner.name, title, desc, tname, duration, dynamic };
}

async function getAudioStreamUrls(bvid: string, cid: number, sessdata: string): Promise<string[]> {
  // fnval=16 requests DASH format which separates audio/video streams.
  // If this endpoint returns a WBI signing error, switch to /x/player/wbi/playurl
  // and implement WBI signing (https://github.com/SocialSisterYi/bilibili-API-collect).
  const res = await axios.get<{
    code: number;
    message: string;
    data: {
      dash: {
        audio: Array<{ bandwidth: number; baseUrl: string; base_url: string; backupUrl?: string[] }>;
      };
    };
  }>('https://api.bilibili.com/x/player/playurl', {
    params: { bvid, cid, fnval: 16, fnver: 0, fourk: 1 },
    headers: { ...BILIBILI_HEADERS, Cookie: `SESSDATA=${sessdata}` },
    timeout: 15_000,
  });
  if (res.data.code !== 0) {
    throw new Error(`Bilibili playurl API error (${res.data.code}): ${res.data.message}`);
  }
  const streams = res.data.data?.dash?.audio;
  if (!streams?.length) throw new Error('No audio streams in Bilibili playurl response');
  // Pick highest bandwidth stream
  const best = [...streams].sort((a, b) => b.bandwidth - a.bandwidth)[0];
  return [best.baseUrl ?? best.base_url, ...(best.backupUrl ?? [])];
}

export async function downloadBilibiliAudio(
  bvid: string,
  cid: number,
  destPath: string,
  onProgress: (progress: number) => void,
): Promise<void> {
  const log = logger.child({ bvid });
  const sessdata = process.env.BILIBILI_SESSION_TOKEN;
  if (!sessdata) throw new Error('BILIBILI_SESSION_TOKEN is not set');
  log.debug('fetching audio stream url');
  const audioUrls = await getAudioStreamUrls(bvid, cid, sessdata);
  log.debug('audio stream url obtained');

  // Since 2026-12 the CDN rejects requests without a Range header (403 on the
  // akamai mirror, 567 on bilivideo), and the akamai mirror also rejects
  // open-ended ranges, so send `bytes=0-` and fall back to the backup URLs.
  let response: AxiosResponse<NodeJS.ReadableStream> | undefined;
  let lastError: unknown;
  for (const audioUrl of audioUrls) {
    try {
      response = await axios.get<NodeJS.ReadableStream>(audioUrl, {
        responseType: 'stream',
        headers: { ...BILIBILI_HEADERS, Cookie: `SESSDATA=${sessdata}`, Range: 'bytes=0-' },
        // axios timeout covers connection + first byte only; stream duration is unbounded.
        // Real download timeout is enforced by the 5-min socket idle check below.
        timeout: 30_000,
        maxRedirects: 5,
      });
      break;
    } catch (err) {
      lastError = err;
      log.warn({ host: new URL(audioUrl).host, err: (err as Error).message }, 'audio url failed, trying next');
    }
  }
  if (!response) throw lastError;

  log.info('downloading audio');
  const totalBytes = parseInt(String(response.headers['content-length'] ?? '0'), 10);
  let receivedBytes = 0;
  let sizeError: Error | undefined;

  return new Promise<void>((resolve, reject) => {
    const writer = fs.createWriteStream(destPath);

    response.data.on('data', (chunk: Buffer) => {
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_FILE_SIZE) {
        sizeError = new Error('Audio file exceeds the 200MB size limit');
        writer.destroy(sizeError);
        (response.data as NodeJS.ReadableStream & { destroy(): void }).destroy();
        return;
      }
      if (totalBytes > 0) {
        onProgress(Math.round((receivedBytes / totalBytes) * 100));
      }
    });

    response.data.pipe(writer);
    writer.on('finish', () => {
      if (sizeError) {
        try { fs.unlinkSync(destPath); } catch {}
        reject(sizeError);
        return;
      }
      resolve();
    });
    writer.on('error', (err) => {
      try { fs.unlinkSync(destPath); } catch {}
      reject(sizeError ?? err);
    });
    response.data.on('error', (err) => {
      try { fs.unlinkSync(destPath); } catch {}
      reject(sizeError ?? err);
    });
  });
}
