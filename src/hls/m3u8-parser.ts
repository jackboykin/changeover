import type { StreamVariant } from '../types';

export const MEDIA_SEQUENCE_TAG = '#EXT-X-MEDIA-SEQUENCE:';
export const LIVE_SEQUENCE_TAG = '#EXT-X-TWITCH-LIVE-SEQUENCE:';

const DIGITS = /\d+/uy;

function headerTag(text: string, tag: string): number {
  const at = text.indexOf(tag);
  const first = text.indexOf('#EXTINF');
  return at !== -1 && (first === -1 || at < first) ? at : -1;
}

// Header only: a stitched playlist repeats LIVE-SEQUENCE inline, after its ads.
export function headerInt(text: string, tag: string): number | null {
  const at = headerTag(text, tag);
  if (at === -1) return null;
  DIGITS.lastIndex = at + tag.length;
  const digits = DIGITS.exec(text);
  return digits ? Number(digits[0]) : null;
}

const LIVE_EDGE_SEGMENTS = 3;

export function fromLiveEdge(text: string, keep = LIVE_EDGE_SEGMENTS): string {
  const lines = text.split('\n');
  const segments = lines.flatMap((line, i) => (line.startsWith('#EXTINF') ? [i] : []));
  const drop = segments.length - keep;
  if (drop <= 0) return text;
  const gone = new Set<number>();
  for (const i of segments.slice(0, drop)) {
    gone.add(i).add(i + 1);
    if (lines[i - 1]?.startsWith('#EXT-X-PROGRAM-DATE-TIME') === true) gone.add(i - 1);
  }
  let out = lines.filter((_, i) => !gone.has(i)).join('\n');
  for (const tag of [MEDIA_SEQUENCE_TAG, LIVE_SEQUENCE_TAG]) {
    const n = headerInt(out, tag);
    if (n !== null) out = out.replace(tag + n, tag + (n + drop));
  }
  return out;
}

const AUDIO_CODEC = /^(mp4a|ac-3|ec-3|opus|flac)/u;

// The video sample entry, such as avc1 or hev1.
export function videoCodec(codecs: string): string {
  const video = codecs
    .split(',')
    .map((c) => c.trim())
    .find((c) => !AUDIO_CODEC.test(c));
  return video?.split('.')[0] ?? '';
}

// A rendition's container and video codec. fMP4 names an init segment before its first media
// segment; MPEG-TS has none. Changing either inside one rendition is a seam the player can't see.
export function mediaFormat(playlist: string, codecs: string): string {
  const fmp4 = headerTag(playlist, '#EXT-X-MAP') !== -1;
  return `${fmp4 ? 'fmp4' : 'ts'}/${videoCodec(codecs)}`;
}

const ATTRIBUTE = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/gu;

export function parseAttributes(list: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const [, key, quoted, bare] of list.matchAll(ATTRIBUTE)) attrs[key!] = quoted ?? bare!;
  return attrs;
}

const STREAM_INF_TAG = '#EXT-X-STREAM-INF:';
const RESOLUTION = /^(\d+)x(\d+)$/u;

// Video renditions only, with their URLs resolved against the master's.
export function parseMasterPlaylist(text: string, masterUrl: string): StreamVariant[] {
  const lines = text.split(/\r?\n/u);
  const variants: StreamVariant[] = [];
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!;
    const uri = lines[i + 1]!;
    if (!line.startsWith(STREAM_INF_TAG) || !uri.includes('.m3u8')) continue;
    const attrs = parseAttributes(line.slice(STREAM_INF_TAG.length));
    const size = RESOLUTION.exec(attrs['RESOLUTION'] ?? '');
    if (!size) continue;
    variants.push({
      url: new URL(uri, masterUrl).href,
      resolution: size[0],
      width: Number(size[1]),
      height: Number(size[2]),
      frameRate: Number(attrs['FRAME-RATE'] ?? 0),
      codecs: attrs['CODECS'] ?? '',
    });
  }
  return variants;
}
