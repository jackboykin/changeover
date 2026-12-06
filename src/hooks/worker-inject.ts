import type { MainToWorkerMessage } from '../types';
import { EMPTY_MP4_DATA_URI } from '../utils/constants';
import { classifyHlsUrl, urlShape } from '../utils/url';
import { createHlsFetch, type HlsAdapter } from './hls-fetch';

interface WorkerScope {
  addEventListener(
    type: 'message',
    listener: (e: MessageEvent<MainToWorkerMessage | undefined>) => void,
  ): void;
  postMessage(data: unknown): void;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

// The worker's half of the playlist protocol: it hands each playlist to the page to process, and
// keeps the ad segment URLs the page sends back. Runs in the worker from its source text.
function connectToPage(ws: WorkerScope): HlsAdapter {
  let adSegmentUrls = new Set<string>();
  const pending = new Map<string, (text: string) => void>();
  let nextRequestId = 0;

  ws.addEventListener('message', ({ data }) => {
    if (data?.key !== 'M3U8Response') return;
    if (data.adUrls) adSegmentUrls = new Set(data.adUrls);
    pending.get(data.id)?.(data.text);
    pending.delete(data.id);
  });

  const trace = (ev: string, data?: Record<string, unknown>): void => {
    ws.postMessage({ key: 'TraceEvent', cat: 'worker', ev, data });
  };

  const serve = (url: string, text: string, isMaster: boolean): Promise<string> =>
    new Promise((resolve) => {
      const id = `r${++nextRequestId}`;
      const timer = setTimeout(() => {
        if (pending.delete(id)) {
          trace('m3u8-timeout', { isMaster });
          resolve(text);
        }
      }, 10_000);
      pending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      ws.postMessage({ key: 'M3U8Request', id, url, text, isMaster });
    });

  return { isAd: (url: string) => adSegmentUrls.has(url), serve, trace };
}

// Runs in the worker from its source text, so it can only use its arguments.
function workerMain(
  makeFetch: typeof createHlsFetch,
  connect: typeof connectToPage,
  emptyMp4: string,
  classify: typeof classifyHlsUrl,
  shape: typeof urlShape,
): void {
  const ws = self as unknown as WorkerScope;
  ws.fetch = makeFetch(ws.fetch.bind(ws), connect(ws), emptyMp4, classify, shape);
  ws.postMessage({ key: 'WorkerReady' });
}

export function buildWorkerInjectionCode(): string {
  const args = [createHlsFetch, connectToPage, JSON.stringify(EMPTY_MP4_DATA_URI), classifyHlsUrl, urlShape];
  return `(${workerMain.toString()})(${args.map(String).join(', ')});`;
}
