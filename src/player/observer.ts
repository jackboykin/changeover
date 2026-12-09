import { trace } from '../trace';
import { hardFlush, playerOf, videoOf } from './player';

const SAMPLE_INTERVAL_MS = 1000;
const BREAK_TRAILING_MS = 30_000;

// The flush lands at 0.3 + 3 × 2.5 ≈ 7.8s, past a benign ~7.2s cold decoder init.
const RECOVERY_FIRST_LOOK_MS = 300;
const RECOVERY_RETRY_MS = 2500;
const RECOVERY_MAX_ACTIONS = 4;
const RECOVERY_MAX_LOOKS = 12;
const STUCK_BUFFER_S = 0.5;
// A quarter of realtime: a stream crawling forward is still broken.
const PROGRESS_MIN_S = (RECOVERY_RETRY_MS / 1000) * 0.25;
// A return freeze can raise no event at all, so the sampler arms the ladder itself.
const FREEZE_TICKS = 2;

const seams = new Map<string, number>();
const starved = new Set<string>();
let timer: ReturnType<typeof setInterval> | null = null;
const stills = new WeakMap<HTMLVideoElement, { t: number; still: number }>();
const laddered = new WeakSet<HTMLVideoElement>();

function bufferAhead(v: HTMLVideoElement): number {
  const b = v.buffered;
  return b.length > 0 ? b.end(b.length - 1) - v.currentTime : 0;
}

function rangesOf(v: HTMLVideoElement): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < v.buffered.length; i++) out.push([v.buffered.start(i), v.buffered.end(i)]);
  return out;
}

const GAP_MIN_S = 0.1;
export function gapJumpTarget(ranges: ReadonlyArray<readonly [number, number]>, t: number): number | null {
  let forward: [number, number] | null = null;
  for (const [start, end] of ranges) {
    if (start - GAP_MIN_S <= t && t <= end) {
      if (end - t >= STUCK_BUFFER_S) return null;
    } else if (start > t + GAP_MIN_S && (forward === null || start < forward[0])) {
      forward = [start, end];
    }
  }
  return forward === null ? null : Math.min(forward[0] + GAP_MIN_S, forward[1]);
}

function videoState(v: HTMLVideoElement | null): Record<string, unknown> {
  if (!v) return { video: false };
  const ivs = playerOf(v);
  return {
    player: ivs?.getState?.(),
    held: ivs?.isPaused?.(),
    t: Number(v.currentTime.toFixed(2)),
    ahead: Number(bufferAhead(v).toFixed(2)),
    paused: v.paused,
    readyState: v.readyState,
    ranges: v.buffered.length,
  };
}

export function inSeam(channel: string): boolean {
  return (seams.get(channel) ?? 0) > Date.now();
}

// A player paused on purpose polls nothing, so the pause holds its break open.
function tick(): void {
  for (const channel of seams.keys()) {
    const v = videoOf(channel);
    if (v && held(v)) seams.set(channel, Date.now() + BREAK_TRAILING_MS);
    if (inSeam(channel)) sample(channel, v);
    else {
      seams.delete(channel);
      starved.delete(channel);
    }
  }
  if (seams.size === 0 && timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

// A channel's seam window closes a while after its last ad poll, so it also closes when the
// viewer leaves mid-break and the polls stop.
export function adPolled(channel: string, live = true): void {
  seams.set(channel, Date.now() + BREAK_TRAILING_MS);
  if (live) starved.delete(channel);
  else starved.add(channel);
  timer ??= setInterval(tick, SAMPLE_INTERVAL_MS);
}

export function sample(channel: string, v = videoOf(channel)): void {
  trace('sample', 'tick', { channel, ...videoState(v) });
  if (!v) return;

  const prev = stills.get(v);
  const still = prev?.t === v.currentTime ? prev.still + 1 : 0;
  stills.set(v, { t: v.currentTime, still });
  if (still >= FREEZE_TICKS && !laddered.has(v) && !starved.has(channel) && watched(v))
    arm(v, channel, 'freeze');
}

// The player's pause flag is set by a pause through its API, and left clear when the player parks
// its element on a stall.
function held(v: HTMLVideoElement): boolean {
  return v.paused && playerOf(v)?.isPaused?.() === true;
}

function watched(v: HTMLVideoElement): boolean {
  return !held(v) && !v.ended;
}

function play(v: HTMLVideoElement): void {
  const ivs = playerOf(v);
  if (ivs) ivs.play();
  else v.play().catch(() => {});
}

// The player rebuffers an unpaused element itself, but never sees a freeze with buffer ahead.
function remedy(v: HTMLVideoElement, level: number): 'gap-jump' | 'play' | 'ivs-flush' | 'wait' | null {
  if (!watched(v)) return null;
  if (level >= RECOVERY_MAX_ACTIONS) return 'wait';
  if (gapJumpTarget(rangesOf(v), v.currentTime) !== null) return 'gap-jump';
  if (v.paused) return level < RECOVERY_MAX_ACTIONS - 1 ? 'play' : 'ivs-flush';
  if ((stills.get(v)?.still ?? 0) < FREEZE_TICKS) return null;
  return bufferAhead(v) < STUCK_BUFFER_S ? 'wait' : 'ivs-flush';
}

function arm(video: HTMLVideoElement, channel: string, type: string): void {
  const armed = !laddered.has(video);
  trace('stall', 'event', {
    type,
    channel,
    armed,
    videos: document.querySelectorAll('video').length,
    ...videoState(video),
  });
  if (!armed) return;
  laddered.add(video);
  recover(video, channel, { taken: 0, looks: 0, lastT: video.currentTime });
}

interface Look {
  taken: number;
  looks: number;
  lastT: number;
}

// How a ladder ends. A null event ends it quietly, as for a ladder that never acted.
interface Ending {
  ev: string | null;
  data?: Record<string, unknown>;
}

function recover(target: HTMLVideoElement, channel: string, look: Look): void {
  const delay = look.taken === 0 && look.looks === 0 ? RECOVERY_FIRST_LOOK_MS : RECOVERY_RETRY_MS;
  setTimeout(() => {
    let next: Look | Ending;
    try {
      next = step(target, channel, look);
    } catch (err) {
      next = { ev: 'threw', data: { err: String(err) } };
    }
    if ('ev' in next) {
      if (next.ev !== null) trace('recover', next.ev, next.data);
      laddered.delete(target);
    } else {
      recover(target, channel, next);
    }
  }, delay);
}

function step(target: HTMLVideoElement, channel: string, { taken, looks, lastT }: Look): Look | Ending {
  const v = videoOf(channel);
  if (v !== target) return { ev: null };
  const end = (ev: string, extra: Record<string, unknown> = {}): Ending => ({
    ev,
    data: { taken, looks, ...extra, ...videoState(v) },
  });

  if (looks >= RECOVERY_MAX_LOOKS) return end('gave-up');

  let level = taken;
  if (level > 0 && v.currentTime > lastT + PROGRESS_MIN_S) {
    trace('recover', 'progress', { from: level, ...videoState(v) });
    level = 0;
    stills.delete(v);
  }

  const action = starved.has(channel) ? null : remedy(v, level);
  if (action === null) return taken > 0 ? end('settled') : { ev: null };
  let at = v.currentTime;
  if (action === 'wait') return { taken: level, looks: looks + 1, lastT: at };
  trace('recover', action, { taken: level, looks, action, ...videoState(v) });

  if (action === 'gap-jump') {
    at = gapJumpTarget(rangesOf(v), at)!;
    v.currentTime = at;
  } else if (action === 'play') {
    play(v);
  } else {
    void hardFlush(channel).then((acted) => {
      if (!acted) play(v);
    });
  }
  // A flush is the last action: it verifies its own reload.
  return { taken: action === 'ivs-flush' ? RECOVERY_MAX_ACTIONS : level + 1, looks: looks + 1, lastT: at };
}

const STALL_EVENTS = ['waiting', 'stalled', 'error'] as const;

function onStall(e: Event): void {
  for (const channel of seams.keys()) {
    if (inSeam(channel) && !starved.has(channel) && videoOf(channel) === e.target)
      arm(e.target as HTMLVideoElement, channel, e.type);
  }
}

export function installObserver(): void {
  // Media events don't bubble, so they are caught on the document as they pass down.
  for (const type of STALL_EVENTS) document.addEventListener(type, onStall, true);
}
