import type { GQLHeaders, StreamVariant } from '../types';
import { AD_SIGNIFIER } from '../utils/constants';
import { parseMasterPlaylist, videoCodec } from './m3u8-parser';
import { mintUsherUrl, type TokenFlavor, type UsherTarget } from './usher';
import { trace } from '../trace';

// Twitch stitches a commercial only into playlists being fetched when it starts, so each line is
// opened when its channel loads and fetched only during breaks.
interface Line {
  readonly flavor: TokenFlavor;
  ladder: StreamVariant[] | null;
  served: StreamVariant | null;
  wanted: string;
  text: string;
  stitched: boolean;
  fetchedAt: number;
  acquiredAt: number;
  inflight: Promise<void> | null;
  failCount: number;
  retryAt: number;
}

interface Channel {
  target: UsherTarget;
  readonly lines: Line[];
  wanted: StreamVariant | null;
  lastPollAt: number;
  timer: ReturnType<typeof setInterval> | null;
  serving: Line | null;
}

const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;

// Half the player's ~2s reload.
const REFRESH_MS = 1000;
const STALE_MS = 2500;
const POLL_IDLE_MS = 6000;
const POLL_BUDGET_MS = 1000;
const FETCH_TIMEOUT_MS = 5000;

// Popout skips the guest prerolls embed gets; the 360p android floor skips them more often still.
const TIERS: readonly TokenFlavor[] = [
  { playerType: 'popout', platform: 'web' },
  { playerType: 'autoplay', platform: 'android' },
];

const fresh = (line: Line): boolean => Date.now() - line.fetchedAt < STALE_MS;
const clean = (line: Line): boolean => line.ladder !== null && !line.stitched;

export class BackupStreamManager {
  private channels = new Map<string, Channel>();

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

  warm(target: UsherTarget): void {
    const ch = this.channel(target);
    for (const line of ch.lines) if (line.ladder === null) void this.refresh(ch, line);
  }

  release(channelName: string): void {
    const ch = this.channels.get(channelName);
    if (ch?.timer != null) clearInterval(ch.timer);
    this.channels.delete(channelName);
  }

  served(channelName: string): StreamVariant | null {
    return this.channels.get(channelName)?.serving?.served ?? null;
  }

  // A poll past its budget serves nothing, so the player gets the original with its ads marked,
  // while the network work goes on to land for a later poll.
  poll(target: UsherTarget, variant: StreamVariant): Promise<string | null> {
    const ch = this.channel(target);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        trace('backup', 'poll-late', { channel: target.channelName, budget: POLL_BUDGET_MS });
        resolve(null);
      }, POLL_BUDGET_MS);
    });
    return Promise.race([this.pick(ch, variant), late]).finally(() => {
      clearTimeout(timer);
    });
  }

  private channel(target: UsherTarget): Channel {
    let ch = this.channels.get(target.channelName);
    if (!ch) {
      ch = {
        target,
        lines: TIERS.map((flavor) => ({
          flavor,
          ladder: null,
          served: null,
          wanted: '',
          text: '',
          stitched: false,
          fetchedAt: 0,
          acquiredAt: 0,
          inflight: null,
          failCount: 0,
          retryAt: 0,
        })),
        wanted: null,
        lastPollAt: 0,
        timer: null,
        serving: null,
      };
      this.channels.set(target.channelName, ch);
    }
    ch.target = target;
    return ch;
  }

  private async pick(ch: Channel, variant: StreamVariant): Promise<string | null> {
    const now = Date.now();
    if (now - ch.lastPollAt > POLL_IDLE_MS) ch.serving = null;
    ch.lastPollAt = now;
    ch.wanted = variant;
    for (const line of ch.lines) this.aim(ch, line, variant);
    this.renew(ch, false);
    this.startRefresh(ch);

    for (const line of ch.lines) {
      // oxlint-disable-next-line no-await-in-loop
      if (!fresh(line)) await this.refresh(ch, line);
      if (clean(line) && fresh(line)) return this.serve(ch, line);
    }
    return null;
  }

  private renew(ch: Channel, all: boolean): void {
    for (const line of ch.lines) {
      if (all || !fresh(line)) void this.refresh(ch, line);
      if (clean(line)) return;
    }
  }

  private serve(ch: Channel, line: Line): string {
    if (ch.serving !== line) {
      ch.serving = line;
      trace('backup', 'serving', {
        channel: ch.target.channelName,
        flavor: line.flavor.playerType,
        rendition: line.served?.resolution,
      });
    }
    return line.text;
  }

  private aim(ch: Channel, line: Line, variant: StreamVariant): void {
    if (line.ladder === null || line.wanted === variant.resolution) return;
    const chosen = pickVariant(line.ladder, variant)!;
    traceMatch(ch.target.channelName, line, variant, chosen);
    line.wanted = variant.resolution;
    if (chosen === line.served) return;
    line.served = chosen;
    line.fetchedAt = 0;
  }

  private startRefresh(ch: Channel): void {
    if (ch.timer !== null) return;
    const timer = setInterval(() => {
      const wanted =
        this.channels.get(ch.target.channelName) === ch && Date.now() - ch.lastPollAt <= POLL_IDLE_MS;
      if (wanted) {
        this.renew(ch, true);
        return;
      }
      clearInterval(timer);
      ch.timer = null;
    }, REFRESH_MS);
    // So it never holds a test open.
    (timer as { unref?: () => void }).unref?.();
    ch.timer = timer;
  }

  private refresh(ch: Channel, line: Line): Promise<void> {
    if (line.inflight) return line.inflight;
    if (Date.now() < line.retryAt) return Promise.resolve();
    line.inflight = this.renewLine(ch, line).finally(() => {
      line.inflight = null;
    });
    return line.inflight;
  }

  private async renewLine(ch: Channel, line: Line): Promise<void> {
    if (line.ladder !== null && (await this.fetchMedia(ch, line))) return;
    if ((await this.acquire(ch, line)) && (await this.fetchMedia(ch, line))) {
      line.failCount = 0;
      return;
    }
    this.recordFailure(ch, line);
  }

  private async acquire(ch: Channel, line: Line): Promise<boolean> {
    const channel = ch.target.channelName;
    const flavor = line.flavor.playerType;
    const startedAt = Date.now();
    try {
      const masterUrl = await mintUsherUrl(ch.target, this.guestHeaders(), this.realFetch, line.flavor);
      if (!masterUrl) return false;
      const resp = await this.realFetch(masterUrl);
      if (resp.status !== 200) return false;
      const ladder = parseMasterPlaylist(await resp.text(), masterUrl);
      if (ladder.length === 0) return false;

      Object.assign(line, { ladder, served: null, wanted: '', fetchedAt: 0, acquiredAt: Date.now() });
      this.aim(ch, line, ch.wanted ?? ladder[0]!);
      trace('backup', 'acquired', { channel, flavor, ms: Date.now() - startedAt });
      return true;
    } catch (err) {
      trace('backup', 'acquire-error', { channel, flavor, err: String(err) });
      return false;
    }
  }

  private async fetchMedia(ch: Channel, line: Line): Promise<boolean> {
    let reason = 'fetch-error';
    const at = Date.now();
    try {
      const resp = await this.realFetch(line.served!.url);
      if (resp.status === 200) {
        const text = await resp.text();
        if (at > line.fetchedAt) this.record(ch, line, text, at);
        return true;
      }
      reason = `status-${resp.status}`;
    } catch {}
    trace('backup', 'line-dropped', {
      channel: ch.target.channelName,
      flavor: line.flavor.playerType,
      reason,
      ageMs: Date.now() - line.acquiredAt,
    });
    line.ladder = null;
    line.served = null;
    return false;
  }

  private record(ch: Channel, line: Line, text: string, at: number): void {
    const stitched = text.includes(AD_SIGNIFIER);
    if (stitched !== line.stitched || line.fetchedAt === 0) {
      trace('backup', 'line-state', {
        channel: ch.target.channelName,
        flavor: line.flavor.playerType,
        stitched,
        ageMs: at - line.acquiredAt,
      });
    }
    line.text = text;
    line.stitched = stitched;
    line.fetchedAt = at;
  }

  // Signed in, every token Twitch mints for the account carries the account's ad break.
  private guestHeaders(): GQLHeaders {
    return { ...this.getHeaders(), deviceId: null, authorization: null, integrity: null };
  }

  private recordFailure(ch: Channel, line: Line): void {
    line.failCount++;
    const cap = Math.min(BACKOFF_BASE_MS * 2 ** line.failCount, BACKOFF_MAX_MS);
    line.retryAt = Date.now() + Math.random() * cap;
    trace('backup', 'backoff', {
      channel: ch.target.channelName,
      flavor: line.flavor.playerType,
      failCount: line.failCount,
      untilMs: line.retryAt - Date.now(),
    });
  }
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

function traceMatch(channel: string, line: Line, target: StreamVariant, chosen: StreamVariant): void {
  trace('backup', 'variant-match', {
    channel,
    flavor: line.flavor.playerType,
    target: target.resolution,
    targetCodec: videoCodec(target.codecs),
    chosenCodec: videoCodec(chosen.codecs),
    chosen: chosen.resolution,
    exact: chosen.resolution === target.resolution,
    offered: line.ladder!.map((v) => v.resolution).join(','),
  });
}
