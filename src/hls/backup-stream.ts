import type { GQLHeaders, StreamVariant } from '../types';
import { AD_SIGNIFIER } from '../utils/constants';
import { parseMasterPlaylist, videoCodec } from './m3u8-parser';
import { mintGuestUrl, mintUsherUrl, type TokenFlavor, type UsherTarget } from './usher';
import { trace } from '../trace';
import { channelFromUsherUrl } from '../utils/url';

interface Acquired {
  ladder: StreamVariant[];
  served: StreamVariant;
  text: string;
  flavor: string;
}

interface Session extends Acquired {
  acquiredAt: number;
  resolution: string;
  fetchedAt: number;
  lastPollAt: number;
  timer: ReturnType<typeof setInterval> | null;
}

interface Pending {
  pending: true;
}

interface Backoff {
  failCount: number;
  until: number;
}

const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;

// Half the player's ~2s reload.
const REFRESH_MS = 1000;
const STALE_MS = 2500;
const POLL_IDLE_MS = 6000;
// A poll's least budget: well inside the player's buffer, which drains in 2–4s once its polls
// go unanswered.
const POLL_BUDGET_MS = 1000;
const FETCH_TIMEOUT_MS = 5000;

const POPOUT: TokenFlavor = { playerType: 'popout', platform: 'web' };
const ANDROID: TokenFlavor = { playerType: 'autoplay', platform: 'android' };

// Each session refreshes itself, so a poll serves a copy already fetched instead of waiting on
// the network inside the player's reload.
export class BackupStreamManager {
  private sessions = new Map<string, Session | Pending>();
  private backoffs = new Map<string, Backoff>();
  private stashes = new Map<string, { url: Promise<string | null>; at: number }>();
  private sides = new Map<string, StreamVariant[]>();
  // How long the last acquire took. The next is given that and half again before it counts as
  // stuck.
  private acquireMs = 0;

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

  // A session open when a commercial starts takes it once fetched again.
  endBreak(target: UsherTarget): void {
    this.stopRefresh(this.sessions.get(target.channelName));
    this.sessions.delete(target.channelName);
    this.stash(target);
  }

  stash(target: UsherTarget): void {
    if (this.stashes.has(target.channelName)) return;
    const url = this.mintGuest(target, POPOUT).catch(() => null);
    this.stashes.set(target.channelName, { url, at: Date.now() });
  }

  // Twitch's picture-by-picture player, which opens beside the stream before a break.
  side(masterUrl: string, text: string): void {
    const channel = channelFromUsherUrl(masterUrl);
    if (!channel) return;
    const ladder = parseMasterPlaylist(text, masterUrl);
    this.sides.set(channel, ladder);
    trace('backup', 'side-ladder', { channel, offered: ladder.map((v) => v.resolution).join(',') });
  }

  release(channelName: string): void {
    this.stashes.delete(channelName);
    this.sides.delete(channelName);
    this.stopRefresh(this.sessions.get(channelName));
    this.sessions.delete(channelName);
    this.backoffs.delete(channelName);
  }

  served(channelName: string): StreamVariant | null {
    const session = this.sessions.get(channelName);
    return session && !('pending' in session) ? session.served : null;
  }

  // A poll past its budget serves nothing, so the player gets the original with its ads marked,
  // while the network work goes on to land for a later poll.
  poll(target: UsherTarget, variant: StreamVariant): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      const budget = Math.min(Math.max(POLL_BUDGET_MS, this.acquireMs * 1.5), FETCH_TIMEOUT_MS);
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
    const { channelName } = target;
    const existing = this.sessions.get(channelName);
    if (existing && 'pending' in existing) return null;
    if (existing) {
      if (existing.resolution !== variant.resolution) this.switchVariant(channelName, existing, variant);
      const now = Date.now();
      const resuming = now - existing.lastPollAt > POLL_IDLE_MS;
      existing.lastPollAt = now;
      this.startRefresh(channelName, existing);
      if (now - existing.fetchedAt < STALE_MS) return existing.text;

      // A failed refresh mid-break waits a poll; after a polling gap the URL has likely aged, so
      // acquire now.
      const text = await this.fetchMedia(channelName, existing);
      if (text !== null || !resuming) return text;
    }

    const backoff = this.backoffs.get(channelName);
    if (backoff && Date.now() < backoff.until) return null;
    return this.acquire(target, variant);
  }

  // Holds the channel's slot while the flavors race, so a release or break end in the meantime
  // discards the result.
  private async acquire(target: UsherTarget, variant: StreamVariant): Promise<string | null> {
    const { channelName } = target;
    const pending: Pending = { pending: true };
    this.sessions.set(channelName, pending);
    const startedAt = Date.now();
    let acquired: Acquired | null = null;
    try {
      acquired = await this.raceFlavors(target, variant);
    } catch (err) {
      trace('backup', 'acquire-error', { channel: channelName, err: String(err) });
    }

    if (this.sessions.get(channelName) !== pending) {
      trace('backup', 'acquire-discarded', { channel: channelName });
      return null;
    }

    if (!acquired) {
      this.sessions.delete(channelName);
      this.recordFailure(channelName);
      trace('backup', 'acquire-failed', { channel: channelName, ms: Date.now() - startedAt });
      return null;
    }

    this.backoffs.delete(channelName);
    const now = Date.now();
    this.acquireMs = now - startedAt;
    const session: Session = {
      flavor: acquired.flavor,
      ladder: acquired.ladder,
      served: acquired.served,
      acquiredAt: now,
      resolution: variant.resolution,
      text: acquired.text,
      fetchedAt: now,
      lastPollAt: now,
      timer: null,
    };
    this.sessions.set(channelName, session);
    this.startRefresh(channelName, session);
    trace('backup', 'acquired', { channel: channelName, ms: now - startedAt, flavor: acquired.flavor });
    return acquired.text;
  }

  private switchVariant(channelName: string, session: Session, variant: StreamVariant): void {
    trace('backup', 'variant-changed', {
      channel: channelName,
      from: session.resolution,
      to: variant.resolution,
    });
    const chosen = pickVariant(session.ladder, variant)!;
    traceMatch(variant, chosen, session.ladder);
    session.resolution = variant.resolution;
    if (chosen === session.served) return;
    session.served = chosen;
    session.fetchedAt = 0;
  }

  private startRefresh(channelName: string, session: Session): void {
    if (session.timer !== null) return;
    const timer = setInterval(() => {
      const wanted =
        this.sessions.get(channelName) === session && Date.now() - session.lastPollAt <= POLL_IDLE_MS;
      if (wanted) void this.fetchMedia(channelName, session);
      else this.stopRefresh(session);
    }, REFRESH_MS);
    // So it never holds a test open.
    (timer as { unref?: () => void }).unref?.();
    session.timer = timer;
  }

  private stopRefresh(session: Session | Pending | undefined): void {
    if (!session || 'pending' in session || session.timer === null) return;
    clearInterval(session.timer);
    session.timer = null;
  }

  private async fetchMedia(channelName: string, session: Session): Promise<string | null> {
    let reason = 'fetch-error';
    const at = Date.now();
    try {
      const resp = await this.realFetch(session.served.url);
      if (resp.status === 200) {
        const text = await resp.text();
        if (!text.includes(AD_SIGNIFIER)) {
          // A later fetch wins over a slower response.
          if (at > session.fetchedAt) {
            session.text = text;
            session.fetchedAt = at;
          }
          return session.text;
        }
        reason = 'stitched';
      } else {
        reason = `status-${resp.status}`;
      }
    } catch {}
    this.stopRefresh(session);
    if (this.sessions.get(channelName) === session) this.sessions.delete(channelName);
    trace('backup', 'session-dropped', {
      channel: channelName,
      reason,
      flavor: session.flavor,
      ageMs: Date.now() - session.acquiredAt,
    });
    return null;
  }

  private async raceFlavors(target: UsherTarget, variant: StreamVariant): Promise<Acquired | null> {
    // Every chain starts at once and is judged in priority order, so the wait is the slowest chain
    // ahead of the winner rather than their sum. A losing chain is never awaited: tryLadder must
    // not reject.
    const offers: Array<[string, Promise<StreamVariant[] | null>]> = [
      [POPOUT.playerType, this.ladderOf(this.mintGuest(target, POPOUT))],
      ['stash', this.ladderOf(this.takeStash(target.channelName))],
      [ANDROID.playerType, this.ladderOf(this.mintGuest(target, ANDROID))],
      ['side', Promise.resolve(this.sides.get(target.channelName) ?? null)],
    ];
    const chains = offers.map(([flavor, ladder]) => this.tryLadder(target, variant, flavor, ladder));
    for (const chain of chains) {
      // oxlint-disable-next-line no-await-in-loop
      const got = await chain;
      if (!got) continue;
      if (got.stitched) {
        trace('backup', 'flavor-stitched', { channel: target.channelName, flavor: got.flavor });
        continue;
      }
      traceMatch(variant, got.served, got.ladder);
      return got;
    }
    return null;
  }

  private async ladderOf(minted: Promise<string | null>): Promise<StreamVariant[] | null> {
    const masterUrl = await minted;
    if (!masterUrl) return null;
    const resp = await this.realFetch(masterUrl);
    return resp.status === 200 ? parseMasterPlaylist(await resp.text(), masterUrl) : null;
  }

  private async tryLadder(
    target: UsherTarget,
    variant: StreamVariant,
    flavor: string,
    offered: Promise<StreamVariant[] | null>,
  ): Promise<(Acquired & { stitched: boolean }) | null> {
    try {
      const ladder = await offered;
      if (!ladder) return null;
      const chosen = pickVariant(ladder, variant);
      if (!chosen) return null;

      const mediaResp = await this.realFetch(chosen.url);
      if (mediaResp.status !== 200) return null;
      const text = await mediaResp.text();

      return { ladder, served: chosen, text, flavor, stitched: text.includes(AD_SIGNIFIER) };
    } catch (err) {
      trace('backup', 'flavor-error', { channel: target.channelName, flavor, err: String(err) });
      return null;
    }
  }

  private mintGuest(target: UsherTarget, flavor: TokenFlavor): Promise<string | null> {
    return mintGuestUrl(target, this.getHeaders(), this.realFetch, flavor);
  }

  private async takeStash(channelName: string): Promise<string | null> {
    const stash = this.stashes.get(channelName);
    if (!stash) return null;
    this.stashes.delete(channelName);
    trace('backup', 'stash-taken', { channel: channelName, ageMs: Date.now() - stash.at });
    return stash.url;
  }

  private recordFailure(channelName: string): void {
    const backoff = this.backoffs.get(channelName) ?? { failCount: 0, until: 0 };
    backoff.failCount++;
    const cap = Math.min(BACKOFF_BASE_MS * 2 ** backoff.failCount, BACKOFF_MAX_MS);
    backoff.until = Date.now() + Math.random() * cap;
    this.backoffs.set(channelName, backoff);
    trace('backup', 'backoff', {
      channel: channelName,
      failCount: backoff.failCount,
      untilMs: backoff.until - Date.now(),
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
