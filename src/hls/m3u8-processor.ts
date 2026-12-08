import type { AdBreak, GQLHeaders, ChannelStreamInfo, StreamVariant } from '../types';
import { AD_SIGNIFIER } from '../utils/constants';
import {
  parseAttributes,
  parseMasterPlaylist,
  headerInt,
  MEDIA_SEQUENCE_TAG,
  LIVE_SEQUENCE_TAG,
  mediaFormat,
  videoCodec,
} from './m3u8-parser';
import { BackupStreamManager } from './backup-stream';
import { SITE_FLAVOR } from './usher';
import { channelFromUsherUrl, normalizeUrl, urlShape } from '../utils/url';
import { handBack, hardFlush, switchRendition } from '../player/player';
import { adPolled, inSeam } from '../player/observer';
import { trace, digestPlaylist, captureBody, recordBreakSummary } from '../trace';

const STREAM_INFO_TTL_MS = 15 * 60_000;
const AD_REPLACEMENT_URL = 'https://twitch.tv';
const PREFETCH_TAG = '#EXT-X-TWITCH-PREFETCH:';
const DATERANGE_TAG = '#EXT-X-DATERANGE:';

const TRACKING_URL_RE = /(X-TV-TWITCH-AD-[A-Z0-9-]+=")https?:\/\/[^"]*/gu;
// Emptied rather than removed: an empty list makes the player skip verification setup.
const VERIFICATIONS_RE = /(X-TV-TWITCH-AD-ADVERIFICATIONS=")[^"]*/u;

const AD_CDN_URL = /\/adsquared\/|\/_404\/|\/processing/u;

// Live segments are tagged ,live and never come from an ad CDN; everything else is an ad.
// A prefetch is fetched before any #EXTINF is read, so one from an ad source is blanked. It
// follows the last declared source, which is live again in the tail of a break.
export function markAdSegments(
  text: string,
  adSegments: Set<string>,
): { text: string; marked: number; live: number } {
  const hasTracking = text.includes('X-TV-TWITCH-AD-');
  const lines = text.split(/\r?\n/u);
  const lastIdx = lines.length - 1;
  let marked = 0;
  let live = 0;
  let changed = hasTracking;
  let liveSource = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (line.startsWith(DATERANGE_TAG)) {
      const source = parseAttributes(line.slice(DATERANGE_TAG.length))['X-TV-TWITCH-STREAM-SOURCE'];
      if (source !== undefined) liveSource = source === 'live';
      if (hasTracking) {
        lines[i] = line
          .replaceAll(TRACKING_URL_RE, '$1' + AD_REPLACEMENT_URL)
          .replace(VERIFICATIONS_RE, '$1');
      }
    } else if (i < lastIdx && line.startsWith('#EXTINF')) {
      const segUrl = lines[i + 1]!;
      if (!line.includes(',live') || AD_CDN_URL.test(segUrl)) {
        adSegments.add(segUrl);
        marked++;
      } else {
        live++;
      }
    } else if (line.startsWith(PREFETCH_TAG) && !liveSource) {
      adSegments.add(line.slice(PREFETCH_TAG.length).trim());
      lines[i] = '';
      changed = true;
    }
  }

  return { text: changed ? lines.join('\n') : text, marked, live };
}

// The player keys on MEDIA-SEQUENCE, which runs ahead of LIVE-SEQUENCE by every ad a session
// has stitched. Every session shares live numbers, so serving only those lines up the swap to
// the backup and back.
export function liveNumbered(text: string): string {
  const media = headerInt(text, MEDIA_SEQUENCE_TAG);
  const live = headerInt(text, LIVE_SEQUENCE_TAG);
  if (media === null || live === null || media === live) return text;
  return text.replace(MEDIA_SEQUENCE_TAG + media, MEDIA_SEQUENCE_TAG + live);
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

// This cue makes the page open a picture-by-picture ad beside the stream.
const MAF_CUE_RE = /^#EXT-X-DATERANGE:[^\n]*CLASS="twitch-maf-ad"[^\n]*\n?/gmu;

function withoutMafCue(text: string): string {
  return text.includes('twitch-maf-ad') ? text.replaceAll(MAF_CUE_RE, '') : text;
}

let nextBreakId = 1;

function renditionName(v: StreamVariant): string {
  return `${v.resolution} ${videoCodec(v.codecs)}`;
}

export class M3U8Processor {
  private streamInfos = new Map<string, ChannelStreamInfo>();
  private streamByUrl = new Map<string, ChannelStreamInfo>();
  private readonly backupManager: BackupStreamManager;

  constructor(getHeaders: () => GQLHeaders, realFetch: typeof fetch) {
    this.backupManager = new BackupStreamManager(getHeaders, realFetch);
  }

  // The full ladder the player already runs: the android floor would strand a 1440p viewer at 360p.
  async mintSitePath(channelName: string): Promise<string | null> {
    const info = this.streamInfos.get(channelName);
    if (!info) {
      trace('player', 'mint', { flavor: 'NO-STREAM-INFO', channel: channelName });
      return null;
    }
    const url = await this.backupManager.mint(info, SITE_FLAVOR).catch(() => null);
    trace('player', 'mint', { flavor: url ? 'site' : 'FAILED', channel: channelName });
    return url;
  }

  private *liveBreaks(): Generator<AdBreak> {
    for (const info of this.streamInfos.values()) {
      const live = this.liveBreak(info);
      if (live) yield live;
    }
  }

  marks(url: string): boolean {
    for (const { segments } of this.liveBreaks()) if (segments.has(url)) return true;
    return false;
  }

  // Every player on the page shares one worker, so it is sent every live break's ad segments.
  adSegments(): Set<string> {
    const urls = new Set<string>();
    for (const { segments } of this.liveBreaks()) for (const url of segments) urls.add(url);
    return urls;
  }

  async serve(url: string, text: string, isMaster: boolean): Promise<string> {
    try {
      return isMaster ? this.handleMasterPlaylist(url, text) : await this.handleMediaPlaylist(url, text);
    } catch (err) {
      trace('hls', 'process-error', { isMaster, err: String(err) });
      return text;
    }
  }

  handleMasterPlaylist(url: string, text: string): string {
    const masterUrl = normalizeUrl(url);
    const channelName = channelFromUsherUrl(masterUrl);
    if (!channelName) {
      trace('master', 'unmatched', { url: urlShape(masterUrl) });
      return text;
    }

    this.evictStaleStreams();

    const prev = this.streamInfos.get(channelName);
    if (prev) {
      for (const variantUrl of Object.keys(prev.variants)) this.streamByUrl.delete(variantUrl);
    }

    const qIdx = masterUrl.indexOf('?');
    const info: ChannelStreamInfo = {
      channelName,
      lastSeenAt: Date.now(),
      isUsherV2: masterUrl.includes('/api/v2/'),
      usherParams: qIdx >= 0 ? masterUrl.slice(qIdx) : '',
      variants: {},
      // Kept across a master re-fetch (token refresh, our own flush), or a seamed break never flushes.
      break: prev?.break ?? null,
    };
    this.streamInfos.set(channelName, info);

    for (const variant of parseMasterPlaylist(text, masterUrl)) {
      info.variants[variant.url] = variant;
      this.streamByUrl.set(variant.url, info);
    }

    if (!prev) this.backupManager.stash(info);
    trace('master', 'handled', {
      channel: channelName,
      variants: Object.keys(info.variants).length,
      codecs: [...new Set(Object.values(info.variants).map((v) => videoCodec(v.codecs)))].join(','),
      isUsherV2: info.isUsherV2,
    });

    return text;
  }

  async handleMediaPlaylist(url: string, text: string): Promise<string> {
    const mediaUrl = normalizeUrl(url);
    const info = this.streamByUrl.get(mediaUrl);
    if (!info) {
      if (text.includes('#EXT-X-STREAM-INF')) this.backupManager.side(mediaUrl, text);
      trace('poll', 'passthrough', { url: urlShape(mediaUrl), digest: digestPlaylist(text) });
      return text;
    }
    info.lastSeenAt = Date.now();

    return this.process(text, info, info.variants[mediaUrl]!);
  }

  private async process(text: string, info: ChannelStreamInfo, variant: StreamVariant): Promise<string> {
    const rawDigest = digestPlaylist(text);
    const inAd = text.includes(AD_SIGNIFIER);

    const ongoing = this.liveBreak(info);
    const opened = inAd && !ongoing;
    if (opened) this.openBreak(info, variant, text);

    if (!inAd && ongoing) this.closeBreak(info, variant, text);

    const poll = inAd ? await this.serveBreak(text, info, variant) : null;
    if (inAd || ongoing) adPolled(info.channelName, !(info.break?.starved ?? false));
    const served = liveNumbered(withoutMafCue(poll?.served ?? text));
    if (opened && poll?.hit === true) captureBody('break-served', renditionName(variant), served);

    trace('poll', 'decision', {
      breakId: info.break?.id ?? null,
      channel: info.channelName,
      rendition: renditionName(variant),
      codec: variant.codecs,
      digest: rawDigest,
      inAd,
      backup: poll ? { hit: poll.hit, ms: poll.ms } : null,
      served: poll?.hit === true ? digestPlaylist(served) : null,
      markedSegments: poll?.marked ?? 0,
    });

    return served;
  }

  // The backup when one is ready, else the original with its ads marked for empty video.
  private async serveBreak(
    text: string,
    info: ChannelStreamInfo,
    variant: StreamVariant,
  ): Promise<{ served: string; hit: boolean; ms: number; marked: number }> {
    const bt = info.break!;
    const startedAt = Date.now();
    const backup = await this.backupManager.poll(info, variant);
    const ms = Date.now() - startedAt;
    bt.polls++;

    if (backup === null) {
      bt.backupMisses++;
      const result = markAdSegments(text, bt.segments);
      bt.starved = result.live === 0;
      return { served: result.text, hit: false, ms, marked: result.marked };
    }

    bt.backupHits++;
    const joined = bt.starved ? fromLiveEdge(backup) : backup;
    bt.starved = false;
    const from = this.backupManager.served(info.channelName);
    if (from && !bt.seam && mediaFormat(backup, from.codecs) !== mediaFormat(text, variant.codecs)) {
      bt.seam = true;
      bt.handBack = switchRendition(info.channelName, from);
    }
    return { served: joined, hit: true, ms, marked: 0 };
  }

  private openBreak(info: ChannelStreamInfo, variant: StreamVariant, raw: string): void {
    const codec = variant.codecs;
    info.break = {
      id: nextBreakId++,
      startedAt: Date.now(),
      codec,
      seam: false,
      handBack: null,
      segments: new Set(),
      starved: false,
      polls: 0,
      backupHits: 0,
      backupMisses: 0,
    };
    adPolled(info.channelName);
    trace('break', 'start', { breakId: info.break.id, channel: info.channelName, codec });
    captureBody('break-open', renditionName(variant), raw);
  }

  private closeBreak(info: ChannelStreamInfo, variant: StreamVariant, raw: string): void {
    const { id, startedAt, handBack: rendition, segments, starved: _, ...counts } = info.break!;
    info.break = null;
    this.backupManager.endBreak(info);

    // A seam leaves the player's audio timeline out of sync on the return. Handing back the
    // rendition the player left is a switch it handles; a reload resets it when no switch was made.
    if (rendition) handBack(info.channelName, rendition);
    else if (counts.seam) void hardFlush(info.channelName);

    const now = Date.now();
    const summary = {
      breakId: id,
      channel: info.channelName,
      startedAt,
      endedAt: now,
      durationMs: now - startedAt,
      marked: segments.size,
      ...counts,
    };
    trace('break', 'end', summary);
    recordBreakSummary(summary);
    captureBody('break-close', renditionName(variant), raw);
  }

  // A break lives as long as its channel's seam window, which the observer keeps. One left by a
  // viewer who never returned to live expires there, with nothing handed back.
  private liveBreak(info: ChannelStreamInfo): AdBreak | null {
    if (info.break && !inSeam(info.channelName)) {
      trace('break', 'expired', { breakId: info.break.id, channel: info.channelName });
      info.break = null;
      this.backupManager.endBreak(info);
    }
    return info.break;
  }

  private evictStaleStreams(): void {
    const now = Date.now();
    for (const [channelName, info] of this.streamInfos) {
      if (now - info.lastSeenAt <= STREAM_INFO_TTL_MS) continue;
      trace('stream', 'evicted', { channel: channelName, inBreak: info.break !== null });
      for (const url of Object.keys(info.variants)) this.streamByUrl.delete(url);
      this.backupManager.release(channelName);
      this.streamInfos.delete(channelName);
    }
  }
}
