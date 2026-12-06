import type { classifyHlsUrl, urlShape } from '../utils/url';

export interface HlsAdapter {
  isAd(url: string): boolean;
  serve(url: string, text: string, isMaster: boolean): Promise<string>;
  trace(ev: string, data: Record<string, unknown>): void;
}

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

// Runs in both the page and the worker (from its source text), so it uses only its arguments and globals.
export function createHlsFetch(
  realFetch: FetchFn,
  adapter: HlsAdapter,
  emptyMp4: string,
  classify: typeof classifyHlsUrl,
  shape: typeof urlShape,
): FetchFn {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const url = rawUrl.trimEnd();

    if (adapter.isAd(url)) {
      adapter.trace('ad-redirect', { url: shape(url) });
      return realFetch(emptyMp4, init);
    }

    const { isHls, isMaster } = classify(url);
    if (!isHls) return realFetch(input, init);

    return realFetch(typeof input === 'string' ? url : input, init).then(async (resp) => {
      if (resp.status !== 200) {
        adapter.trace('hls-status', { isMaster, status: resp.status, url: shape(url) });
        return resp;
      }
      const body = await adapter.serve(url, await resp.text(), isMaster);
      // Its length and encoding headers described the old body.
      const headers = new Headers(resp.headers);
      headers.delete('content-length');
      headers.delete('content-encoding');
      headers.delete('transfer-encoding');
      return new Response(body, { status: resp.status, statusText: resp.statusText, headers });
    });
  };
}
