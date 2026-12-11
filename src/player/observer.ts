import type { IVSPlayer } from '../types';
import { trace } from '../trace';
import { hardFlush, players, type Player } from './player';

const TICK_MS = 1000;
const BREAK_TRAILING_MS = 30_000;

// How much a player holds while playing, learned the way TCP learns a round trip: a smoothed
// mean and mean deviation. Past the mean and four deviations, and never within the two segments a
// healthy buffer swings by, the rest is backlog.
export interface Hold {
  mean: number;
  dev: number;
}
// Low-latency IVS's own target, until a player shows what its connection needs.
const HOLD_PRIOR: Hold = { mean: 1.7, dev: 0.5 };
const SEGMENT_S = 2;
const REBUFFER_AFTER_JUMP_MS = 10_000;
const STUCK_S = 0.5;
const GAP_MIN_S = 0.1;

const FREEZE_TICKS = 2;

const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30_000;

type Ranges = Array<[number, number]>;

interface Seam {
  until: number;
  starved: boolean;
}

interface Watch {
  t: number;
  still: number;
  played: boolean;
  // A player stopped by an error reads Idle and paused, like a pause on purpose.
  failed: boolean;
  retryAt: number;
  wait: number;
  hold: Hold;
  jumpedAt: number;
}

const seams = new Map<string, Seam>();
const watches = new WeakMap<IVSPlayer, Watch>();

// A channel's seam window closes a while after its last ad poll, so it also closes when the
// viewer leaves mid-break and the polls stop.
export function adPolled(channel: string, live = true): void {
  seams.set(channel, { until: Date.now() + BREAK_TRAILING_MS, starved: !live });
}

export function inSeam(channel: string): boolean {
  return (seams.get(channel)?.until ?? 0) > Date.now();
}

export function backlogPast({ mean, dev }: Hold): number {
  return mean + Math.max(4 * dev, 2 * SEGMENT_S);
}

export function learn(h: Hold, ahead: number): void {
  h.dev += (Math.abs(ahead - h.mean) - h.dev) / 4;
  h.mean += (ahead - h.mean) / 8;
}

export function liveTarget(ranges: Readonly<Ranges>, t: number, hold: Hold | null): number | null {
  const last = ranges.at(-1);
  if (!last) return null;
  const edge = hold ? last[1] - hold.mean : -Infinity;
  if (hold && last[1] - t > backlogPast(hold) && edge > t) return edge;
  const inside = ranges.find(([start, end]) => start - GAP_MIN_S <= t && t <= end);
  if (inside && inside[1] - t >= STUCK_S) return null;
  const forward = ranges.find(([start]) => start > t + GAP_MIN_S);
  return forward ? Math.min(Math.max(forward[0] + GAP_MIN_S, edge), last[1]) : null;
}

export function tick(): void {
  for (const p of players()) {
    const { video: v, ivs, channel } = p;
    if (channel === null || ivs.getDuration?.() !== Infinity || v.ended) continue;
    const w = watchOf(ivs);
    const seam = seams.get(channel);

    // A player paused on purpose polls nothing, so the pause holds its break open.
    if (seam && v.paused && ivs.isPaused?.() === true) seam.until = Date.now() + BREAK_TRAILING_MS;
    const ranges = rangesOf(v);
    if (seam && !inSeam(channel)) seams.delete(channel);
    else if (seam) trace('sample', 'tick', { channel, ...stateOf(p, ranges) });
    // A paused element is the viewer's, an extension's or Twitch's own while it rebuffers.
    if (!v.paused || w.failed) recover(p, channel, w, ranges, seam?.starved === true);
  }
}

function recover(p: Player, channel: string, w: Watch, ranges: Ranges, starved: boolean): void {
  const { video: v, ivs } = p;
  const act = (ev: string, extra: Record<string, unknown> = {}): void => {
    trace('recover', ev, { channel, ...extra, ...stateOf(p, ranges) });
  };
  const state = ivs.getState?.();
  const playing = state === 'Playing';
  if (playing) Object.assign(w, { played: true, failed: false, wait: RETRY_MIN_MS });
  if (state === 'Buffering' && Date.now() - w.jumpedAt < REBUFFER_AFTER_JUMP_MS) {
    w.hold.mean += SEGMENT_S;
    w.jumpedAt = 0;
  }

  const hold = ivs.isLiveLowLatency?.() === false ? null : w.hold;
  const to = liveTarget(ranges, v.currentTime, hold);
  if (to !== null) {
    act('jump', { to: Number(to.toFixed(2)), keep: Number(w.hold.mean.toFixed(2)) });
    v.currentTime = to;
    w.still = 0;
    w.jumpedAt = Date.now();
    return;
  }
  if (hold && playing) learn(hold, aheadOf(ranges, v.currentTime));

  w.still = w.t === v.currentTime ? w.still + 1 : 0;
  w.t = v.currentTime;

  const frozen = playing && w.still >= FREEZE_TICKS && aheadOf(ranges, v.currentTime) >= STUCK_S;
  if (!(frozen || w.failed) || !w.played || Date.now() < w.retryAt) return;
  // A reload in a break serving nothing live mints a session that runs an ad of its own.
  if (starved) return;
  act('reload', { failed: w.failed });
  w.retryAt = Date.now() + w.wait;
  w.wait = Math.min(w.wait * 2, RETRY_MAX_MS);
  w.still = 0;
  void hardFlush(channel);
}

function watchOf(ivs: IVSPlayer): Watch {
  const known = watches.get(ivs);
  if (known) return known;
  const w: Watch = {
    t: -1,
    still: 0,
    played: false,
    failed: false,
    retryAt: 0,
    wait: RETRY_MIN_MS,
    hold: { ...HOLD_PRIOR },
    jumpedAt: 0,
  };
  ivs.addEventListener?.('PlayerError', () => {
    w.failed = true;
  });
  watches.set(ivs, w);
  return w;
}

function rangesOf(v: HTMLVideoElement): Ranges {
  const out: Ranges = [];
  for (let i = 0; i < v.buffered.length; i++) out.push([v.buffered.start(i), v.buffered.end(i)]);
  return out;
}

function aheadOf(ranges: Readonly<Ranges>, t: number): number {
  return (ranges.at(-1)?.[1] ?? t) - t;
}

function stateOf({ video: v, ivs }: Player, ranges: Readonly<Ranges>): Record<string, unknown> {
  return {
    player: ivs.getState?.(),
    held: ivs.isPaused?.(),
    t: Number(v.currentTime.toFixed(2)),
    ahead: Number(aheadOf(ranges, v.currentTime).toFixed(2)),
    paused: v.paused,
    readyState: v.readyState,
    ranges: ranges.length,
  };
}

export function installObserver(): void {
  setInterval(tick, TICK_MS);
}
