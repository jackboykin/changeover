import { trace } from '../trace';
import { hardFlush, playerOf } from './player';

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

let breakActive = false;
let stopSamplingAt = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let last: { v: HTMLVideoElement; t: number; still: number } | null = null;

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
  return {
    t: Number(v.currentTime.toFixed(2)),
    ahead: Number(bufferAhead(v).toFixed(2)),
    paused: v.paused,
    readyState: v.readyState,
    ranges: v.buffered.length,
  };
}

function tick(): void {
  if (!inSeamWindow()) {
    if (timer !== null) clearInterval(timer);
    timer = null;
    return;
  }
  sample(document.querySelector('video'));
}

export function sample(v: HTMLVideoElement | null): void {
  trace('sample', 'tick', { inBreak: breakActive, ...videoState(v) });
  if (!v) return;

  const still = last?.v === v && last.t === v.currentTime && !v.ended ? last.still + 1 : 0;
  last = { v, t: v.currentTime, still };
  if (still === FREEZE_TICKS && !held(v)) arm(v, 'freeze');
}

// The player's pause flag is set by a pause through its API, and left clear when the player parks
// its element on a stall.
function held(v: HTMLVideoElement): boolean {
  return v.paused && playerOf(v)?.isPaused?.() === true;
}

function inSeamWindow(): boolean {
  return breakActive || Date.now() < stopSamplingAt;
}

export function setBreakActive(active: boolean): void {
  breakActive = active;
  if (active) {
    stopSamplingAt = Infinity;
    timer ??= setInterval(tick, SAMPLE_INTERVAL_MS);
  } else {
    stopSamplingAt = Date.now() + BREAK_TRAILING_MS;
  }
}

let ladderTarget: HTMLVideoElement | null = null;

// 'waiting' fires about once a second while stalled, so one ladder per element.
function arm(video: HTMLVideoElement, type: string): void {
  const armed = ladderTarget !== video;
  trace('stall', 'event', {
    type,
    inBreak: breakActive,
    armed,
    videos: document.querySelectorAll('video').length,
    ...videoState(video),
  });
  if (!armed) return;
  ladderTarget = video;
  recover(video, { taken: 0, looks: 0, lastT: video.currentTime });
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

function recover(target: HTMLVideoElement, look: Look): void {
  const delay = look.taken === 0 && look.looks === 0 ? RECOVERY_FIRST_LOOK_MS : RECOVERY_RETRY_MS;
  setTimeout(() => {
    let next: Look | Ending;
    try {
      next = step(target, look);
    } catch (err) {
      next = { ev: 'threw', data: { err: String(err) } };
    }
    if ('ev' in next) {
      if (next.ev !== null) trace('recover', next.ev, next.data);
      if (ladderTarget === target) ladderTarget = null;
    } else {
      recover(target, next);
    }
  }, delay);
}

function step(target: HTMLVideoElement, { taken, looks, lastT }: Look): Look | Ending {
  const v = document.querySelector('video');
  if (v !== target) return { ev: null };
  const end = (ev: string, extra: Record<string, unknown> = {}): Ending => ({
    ev,
    data: { taken, looks, ...extra, ...videoState(v) },
  });

  if (looks >= RECOVERY_MAX_LOOKS) return end('gave-up', { reason: 'looks' });

  let level = taken;
  if (level > 0 && v.currentTime > lastT + PROGRESS_MIN_S) {
    trace('recover', 'progress', { from: level, ...videoState(v) });
    level = 0;
  }

  const stuck = v.paused && !v.ended && bufferAhead(v) < STUCK_BUFFER_S && !held(v);
  if (!stuck) {
    // A park before a buffer hole looks unstuck: unpaused, with buffer counted across the hole.
    if (!v.paused && !v.ended && level < RECOVERY_MAX_ACTIONS && inSeamWindow()) {
      const jump = gapJumpTarget(rangesOf(v), v.currentTime);
      if (jump !== null) {
        trace('recover', 'gap-jump', { taken: level, to: Number(jump.toFixed(2)), ...videoState(v) });
        v.currentTime = jump;
        return { taken: level + 1, looks: looks + 1, lastT: jump };
      }
    }
    return taken > 0 ? end('settled') : { ev: null };
  }

  if (level >= RECOVERY_MAX_ACTIONS) return end('gave-up');

  const action = level === RECOVERY_MAX_ACTIONS - 1 ? 'ivs-flush' : 'play';
  const at = v.currentTime;
  trace('recover', action, { taken: level, looks, action, ...videoState(v) });

  if (action === 'ivs-flush') {
    void hardFlush().then((acted) => {
      if (!acted) v.play().catch(() => {});
    });
  } else {
    v.play().catch(() => {});
  }

  return { taken: level + 1, looks: looks + 1, lastT: at };
}

const STALL_EVENTS = ['waiting', 'stalled', 'error'] as const;

function onStall(e: Event): void {
  arm(e.target as HTMLVideoElement, e.type);
}

export function installObserver(): void {
  let attached: HTMLVideoElement | null = null;

  const attach = (): void => {
    const video = document.querySelector('video');
    if (video === attached) return;
    for (const type of STALL_EVENTS) attached?.removeEventListener(type, onStall);
    attached = video;
    if (!video) {
      trace('player', 'video-lost', {});
      return;
    }
    for (const type of STALL_EVENTS) video.addEventListener(type, onStall);
    trace('player', 'video-found', {});
  };

  attach();
  new MutationObserver(attach).observe(document.body, { childList: true, subtree: true });
}
