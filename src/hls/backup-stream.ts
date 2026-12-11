import type { GQLHeaders, StreamVariant } from '../types';
import { AD_SIGNIFIER } from '../utils/constants';
import { fromLiveEdge, parseMasterPlaylist, videoCodec } from './m3u8-parser';
import { mintUsherUrl, type TokenFlavor, type UsherTarget } from './usher';
import { digestPlaylist, trace } from '../trace';
import { channelFromUsherUrl } from '../utils/url';

// A source in an ad is kept and polled until it plays again: a fresh session would open with an
// ad of its own.
interface Source {
  flavor: string;
  ladder: StreamVariant[];
  rendition: StreamVariant;
  text: string;
  fetchedAt: number;
}

interface Channel {
  sources: Source[];
  step: number;
  retryAt: number;
  retryWait: number;
  breaks: number;
  growing: Promise<void> | null;
  serving: Source | null;
  lastPollAt: number;
  timer: ReturnType<typeof setInterval> | null;
}

// Half the player's ~2s reload.
const REFRESH_MS = 1000;
const STALE_MS = 2500;
const POLL_IDLE_MS = 6000;
// A poll's least budget: well inside the player's buffer, which drains in 2–4s once its polls
// go unanswered.
const POLL_BUDGET_MS = 1000;
const FETCH_TIMEOUT_MS = 5000;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;

// Tried in turn, each only if those before it do not play, as every new session may open with a
// preroll.
const STEPS: ReadonlyArray<TokenFlavor | 'side'> = [
  { playerType: 'embed', platform: 'web' },
  { playerType: 'popout', platform: 'web' },
  { playerType: 'autoplay', platform: 'android' },
  'side',
];

// A session leaving its ad keeps the ad's tags for about 30s more, while its newest segments are
// already live.
const LIVE_EDGE_SEGMENTS = 3;
const AD_TAG = /^#EXT-X-DATERANGE:.*(?:stitched|twitch-ad-)/u;

function playable(text: string): string | null {
  if (!text.includes(AD_SIGNIFIER)) return text;
  const edge = text
    .split('\n')
    .filter((line) => line.startsWith('#EXTINF'))
    .slice(-LIVE_EDGE_SEGMENTS);
  if (edge.length < LIVE_EDGE_SEGMENTS || !edge.every((line) => line.includes(',live'))) return null;
  return fromLiveEdge(text, LIVE_EDGE_SEGMENTS)
    .split('\n')
    .filter((line) => !AD_TAG.test(line))
    .join('\n');
}

export class BackupStreamManager {
  private channels = new Map<string, Channel>();
  private sides = new Map<string, StreamVariant[]>();
  private growMs = 0;

  private readonly getHeaders: () => GQLHeaders;
  private readonly realFetch: typeof fetch;

  constructor(getHeaders: () => GQLHeaders, realFetch: typeof fetch) {
    this.getHeaders = getHeaders;
    this.realFetch = ((input, init) =>
      realFetch(input, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })) as typeof fetch;
  }

  mint(target: UsherTarget, flavor: TokenFlavor): Promise<string | null> {
    return mintUsherUrl(target, this.getHeaders(), this.realFetch, flavor);
  }

  // Twitch's picture-by-picture player, which opens beside the stream before a break.
  side(masterUrl: string, text: string): void {
    const channel = channelFromUsherUrl(masterUrl);
    if (!channel) return;
    const ladder = parseMasterPlaylist(text, masterUrl);
    this.sides.set(channel, ladder);
    trace('backup', 'side-ladder', { channel, offered: ladder.map((v) => v.resolution).join(',') });
  }

  endBreak(channelName: string): void {
    const ch = this.channels.get(channelName);
    if (!ch) return;
    stopRefresh(ch);
    ch.sources = ch.serving ? [ch.serving] : [];
    ch.step = 0;
    ch.breaks++;
  }

  release(channelName: string): void {
    const ch = this.channels.get(channelName);
    if (ch) stopRefresh(ch);
    this.channels.delete(channelName);
    this.sides.delete(channelName);
  }

  served(channelName: string): StreamVariant | null {
    return this.channels.get(channelName)?.serving?.rendition ?? null;
  }

  // A poll past its budget serves nothing, so the player gets the original with its ads marked,
  // while the network work goes on to land for a later poll.
  poll(target: UsherTarget, variant: StreamVariant): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      const budget = Math.min(Math.max(POLL_BUDGET_MS, this.growMs * 1.5), FETCH_TIMEOUT_MS);
      timer = setTimeout(() => {
        trace('backup', 'poll-late', { channel: target.channelName, budget });
        resolve(null);
      }, budget);
    });
    return Promise.race([this.lookup(target, variant), late]).finally(() => {
      clearTimeout(timer);
    });
  }

  private async lookup(target: UsherTarget, variant: StreamVariant): Promise<string | null> {
    const ch = this.channelOf(target.channelName);
    ch.lastPollAt = Date.now();
    this.startRefresh(target.channelName, ch);

    for (const s of ch.sources) {
      if (s.rendition.resolution === variant.resolution) continue;
      const chosen = pickVariant(s.ladder, variant)!;
      traceMatch(variant, chosen, s.ladder);
      if (chosen !== s.rendition) Object.assign(s, { rendition: chosen, fetchedAt: 0 });
    }
    for (const sources of [wanted(ch), ch.sources]) {
      // oxlint-disable-next-line no-await-in-loop
      if (sources.some((s) => stale(s))) await this.refresh(target.channelName, ch, sources);
      const text = this.best(target.channelName, ch);
      if (text !== null) return text;
    }
    if (ch.growing) return null;
    ch.growing = this.grow(target, variant, ch).finally(() => {
      ch.growing = null;
    });
    await ch.growing;
    return this.channels.get(target.channelName) === ch ? this.best(target.channelName, ch) : null;
  }

  private channelOf(channelName: string): Channel {
    let ch = this.channels.get(channelName);
    if (!ch) {
      ch = {
        sources: [],
        step: 0,
        retryAt: 0,
        retryWait: RETRY_MIN_MS,
        breaks: 0,
        growing: null,
        serving: null,
        lastPollAt: 0,
        timer: null,
      };
      this.channels.set(channelName, ch);
    }
    return ch;
  }

  private best(channelName: string, ch: Channel): string | null {
    for (const s of ch.sources) {
      if (stale(s)) continue;
      const text = playable(s.text);
      if (text === null) continue;
      if (ch.serving !== s) trace('backup', 'acquired', { channel: channelName, flavor: s.flavor });
      ch.serving = s;
      return text;
    }
    return null;
  }

  private async grow(target: UsherTarget, variant: StreamVariant, ch: Channel): Promise<void> {
    const { channelName } = target;
    const breaks = ch.breaks;
    while (this.best(channelName, ch) === null) {
      const startedAt = Date.now();
      if (ch.step === STEPS.length && ch.sources.length === 0) {
        if (startedAt < ch.retryAt) return;
        ch.retryAt = startedAt + ch.retryWait;
        ch.retryWait = Math.min(ch.retryWait * 2, RETRY_MAX_MS);
        ch.step = 0;
      }
      const step = STEPS[ch.step++];
      if (step === undefined) return;
      const flavor = step === 'side' ? step : step.playerType;
      const ladder =
        step === 'side'
          ? Promise.resolve(this.sides.get(channelName) ?? null)
          : this.ladderOf(mintUsherUrl(target, this.guestHeaders(), this.realFetch, step));
      // oxlint-disable-next-line no-await-in-loop
      const got = await this.sourceOf(target, variant, flavor, ladder);
      if (this.channels.get(channelName) !== ch || ch.breaks !== breaks) {
        trace('backup', 'acquire-discarded', { channel: channelName });
        return;
      }
      this.growMs = Date.now() - startedAt;
      if (!got) continue;
      trace('backup', 'source', { channel: channelName, flavor, digest: digestPlaylist(got.text) });
      ch.sources.push(got);
      ch.retryWait = RETRY_MIN_MS;
    }
  }

  private async ladderOf(minted: Promise<string | null>): Promise<StreamVariant[] | null> {
    const masterUrl = await minted;
    if (!masterUrl) return null;
    const resp = await this.realFetch(masterUrl);
    return resp.status === 200 ? parseMasterPlaylist(await resp.text(), masterUrl) : null;
  }

  private async sourceOf(
    target: UsherTarget,
    variant: StreamVariant,
    flavor: string,
    offered: Promise<StreamVariant[] | null>,
  ): Promise<Source | null> {
    try {
      const ladder = await offered;
      const rendition = ladder && pickVariant(ladder, variant);
      if (!ladder || !rendition) return null;
      const s: Source = { flavor, ladder, rendition, text: '', fetchedAt: 0 };
      if ((await this.read(s)) !== null) return null;
      traceMatch(variant, rendition, ladder);
      return s;
    } catch (err) {
      trace('backup', 'flavor-error', { channel: target.channelName, flavor, err: String(err) });
      return null;
    }
  }

  private async refresh(channelName: string, ch: Channel, sources: Source[]): Promise<void> {
    await Promise.all(
      sources.map(async (s) => {
        const reason = await this.read(s);
        if (reason === null) return;
        ch.sources = ch.sources.filter((other) => other !== s);
        if (ch.serving === s) ch.serving = null;
        trace('backup', 'source-dropped', { channel: channelName, flavor: s.flavor, reason });
      }),
    );
  }

  private async read(s: Source): Promise<string | null> {
    const at = Date.now();
    try {
      const resp = await this.realFetch(s.rendition.url);
      if (resp.status !== 200) return `status-${resp.status}`;
      const text = await resp.text();
      // A later fetch wins over a slower response.
      if (at > s.fetchedAt) Object.assign(s, { text, fetchedAt: at });
      return null;
    } catch {
      return 'fetch-error';
    }
  }

  private startRefresh(channelName: string, ch: Channel): void {
    if (ch.timer !== null) return;
    const timer = setInterval(() => {
      if (this.channels.get(channelName) === ch && Date.now() - ch.lastPollAt <= POLL_IDLE_MS)
        void this.refresh(channelName, ch, wanted(ch));
      else stopRefresh(ch);
    }, REFRESH_MS);
    (timer as { unref?: () => void }).unref?.();
    ch.timer = timer;
  }

  // Signed in, every token Twitch mints for the account carries the account's ad break.
  private guestHeaders(): GQLHeaders {
    return { ...this.getHeaders(), deviceId: null, authorization: null, integrity: null };
  }
}

function stale(s: Source): boolean {
  return Date.now() - s.fetchedAt >= STALE_MS;
}

function wanted(ch: Channel): Source[] {
  const at = ch.serving ? ch.sources.indexOf(ch.serving) : -1;
  return at === -1 ? ch.sources : ch.sources.slice(0, at + 1);
}

function stopRefresh(ch: Channel): void {
  if (ch.timer === null) return;
  clearInterval(ch.timer);
  ch.timer = null;
}

// The rendition nearest the target: size first, then frame rate, then video codec, so a ladder
// carrying both codecs at one size never hands over a seam it could avoid.
function pickVariant(ladder: readonly StreamVariant[], target: StreamVariant): StreamVariant | null {
  const area = target.width * target.height;
  const codec = videoCodec(target.codecs);
  const cost = (v: StreamVariant): number =>
    Math.abs(v.width * v.height - area) * 4 +
    (v.frameRate === target.frameRate ? 0 : 2) +
    (videoCodec(v.codecs) === codec ? 0 : 1);
  let best: StreamVariant | null = null;
  for (const v of ladder) if (!best || cost(v) < cost(best)) best = v;
  return best;
}

function traceMatch(target: StreamVariant, chosen: StreamVariant, ladder: readonly StreamVariant[]): void {
  trace('backup', 'variant-match', {
    target: target.resolution,
    targetCodec: videoCodec(target.codecs),
    chosenCodec: videoCodec(chosen.codecs),
    chosen: chosen.resolution,
    exact: chosen.resolution === target.resolution,
    offered: ladder.map((v) => v.resolution).join(','),
  });
}
