import type { GQLHeaders } from '../types';
import { TWITCH_CLIENT_ID, EMPTY_MP4_DATA_URI, GQL_URL, GQL_HEADER_FIELDS } from '../utils/constants';
import type { M3U8Processor } from '../hls/m3u8-processor';
import { createHlsFetch } from './hls-fetch';
import { normalizeUrl, classifyHlsUrl, urlShape } from '../utils/url';
import { trace } from '../trace';

const gqlHeaders: GQLHeaders = {
  clientId: TWITCH_CLIENT_ID,
  deviceId: null,
  authorization: null,
  integrity: null,
  version: null,
  session: null,
  accessTokenHash: null,
};

export function getGQLHeaders(): GQLHeaders {
  return { ...gqlHeaders };
}

export function installFetchHook(processor: M3U8Processor): void {
  const hlsFetch = createHlsFetch(
    window.fetch.bind(window),
    {
      isAd: (url) => processor.marks(url),
      serve: (url, text, isMaster) => processor.serve(url, text, isMaster),
      trace: (ev, data) => {
        trace('fetch', ev, data);
      },
    },
    EMPTY_MP4_DATA_URI,
    classifyHlsUrl,
    urlShape,
  );

  window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
    const rawUrl = input instanceof Request ? input.url : String(input);
    if (normalizeUrl(rawUrl).startsWith(GQL_URL)) {
      const rawHeaders = init?.headers ?? (input instanceof Request ? input.headers : null);
      if (rawHeaders) captureHeaders(rawHeaders);
      const body = init?.body;
      if (typeof body === 'string') captureAccessTokenHash(body);
    }
    return hlsFetch(input, init);
  } as typeof fetch;
}

const CAPTURE_HEADERS = [...GQL_HEADER_FIELDS, ['Device-ID', 'deviceId'] as const] as const;

function captureHeaders(raw: HeadersInit): void {
  const headers = new Headers(raw);
  for (const [headerName, field] of CAPTURE_HEADERS) {
    const value = headers.get(headerName);
    if (typeof value === 'string') {
      if (gqlHeaders[field] == null) trace('gql', 'header-captured', { field });
      gqlHeaders[field] = value;
    }
  }
}

type GQLBody = {
  operationName?: unknown;
  extensions?: { persistedQuery?: { sha256Hash?: unknown } };
} | null;

function captureAccessTokenHash(body: string): void {
  try {
    const parsed = JSON.parse(body) as GQLBody;
    const hash = parsed?.extensions?.persistedQuery?.sha256Hash;
    if (parsed?.operationName !== 'PlaybackAccessToken' || typeof hash !== 'string') return;
    if (gqlHeaders.accessTokenHash == null) trace('gql', 'header-captured', { field: 'accessTokenHash' });
    gqlHeaders.accessTokenHash = hash;
  } catch {}
}
