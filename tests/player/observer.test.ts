import { describe, it, expect, mock, beforeEach, afterEach, setSystemTime } from 'bun:test';

let ivsAvailable = true;
let ivsPaused = false;
let channelVideo: unknown = null;
let ivsPlay = mock(() => {});
const ivsPlayThrough = (): void => {
  ivsPlay();
};

const hardFlushMock = mock(() => Promise.resolve(ivsAvailable));

await mock.module('../../src/player/player', () => ({
  hardFlush: hardFlushMock,
  playerOf: () => (ivsAvailable ? { isPaused: () => ivsPaused, play: ivsPlayThrough } : null),
  videoOf: () => channelVideo,
}));

const { installObserver, gapJumpTarget, adPolled, inSeam, sample } =
  await import('../../src/player/observer');
const { clearTrace, traceEntries } = await import('../../src/trace');

const PARK: [number, number][] = [
  [0, 1218.2],
  [1228.0, 1242.0],
];

describe('gapJumpTarget discriminator', () => {
  it('jumps a playhead parked at a hole to just inside the forward range', () => {
    expect(gapJumpTarget(PARK, 1218.2)).toBeCloseTo(1228.1);
  });

  it('jumps when the playhead sits between ranges (inside the hole itself)', () => {
    expect(gapJumpTarget(PARK, 1220.0)).toBeCloseTo(1228.1);
  });

  it('never skips content a decoder stall could still play (contiguous data ahead)', () => {
    expect(gapJumpTarget([[0, 1225.0], PARK[1]!], 1218.2)).toBeNull();
  });

  it('does nothing for plain starvation (no data ahead at all)', () => {
    expect(gapJumpTarget([PARK[0]!], 1218.2)).toBeNull();
    expect(gapJumpTarget([], 42)).toBeNull();
  });

  it('ignores sub-frame jitter holes', () => {
    expect(
      gapJumpTarget(
        [
          [0, 100.0],
          [100.05, 110.0],
        ],
        100.0,
      ),
    ).toBeNull();
  });

  it('never lands past the end of a tiny forward range', () => {
    const target = gapJumpTarget(
      [
        [0, 10],
        [20.0, 20.05],
      ],
      10,
    );
    expect(target).not.toBeNull();
    expect(target!).toBeLessThanOrEqual(20.05);
  });
});

describe('break lifetime', () => {
  const realSetInterval = globalThis.setInterval;
  let tick = (): void => {};

  beforeEach(() => {
    (globalThis as unknown as { setInterval: unknown }).setInterval = (fn: () => void) => {
      tick = fn;
      return 0;
    };
  });

  afterEach(() => {
    (globalThis as unknown as { setInterval: unknown }).setInterval = realSetInterval;
    setSystemTime();
    channelVideo = null;
    ivsPaused = false;
  });

  it('outlasts a pause on purpose, then ends 30s after the resume', () => {
    const t0 = Date.now();
    const at = (ms: number) => setSystemTime(new Date(t0 + ms));
    const video = makeVideo();
    channelVideo = video;
    ivsPaused = true;

    at(0);
    adPolled('p');
    for (let s = 1; s <= 120; s++) {
      at(s * 1000);
      tick();
    }
    video.paused = false;
    ivsPaused = false;
    expect(inSeam('p')).toBe(true);

    at(151_000);
    tick();
    expect(inSeam('p')).toBe(false);
  });
});

interface FakeVideo {
  paused: boolean;
  ended: boolean;
  currentTime: number;
  readyState: number;
  buffered: { length: number; start: (i: number) => number; end: (i: number) => number };
  play: ReturnType<typeof mock>;
  dispatch: (type: string) => void;
}

const listeners: Record<string, ((e: Event) => void)[]> = {};

function makeVideo(over: Partial<FakeVideo> = {}): FakeVideo {
  const v: FakeVideo = {
    paused: true,
    ended: false,
    currentTime: 88.7,
    readyState: 2,
    buffered: { length: 1, start: () => 0, end: () => 88.72 },
    play: mock(() => Promise.resolve()),
    dispatch(type) {
      for (const fn of listeners[type] ?? []) fn({ type, target: v } as unknown as Event);
    },
    ...over,
  };
  return v;
}

describe('stall recovery integration', () => {
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const realDocument = globalThis.document;
  let video: FakeVideo;

  function installFakeDom(v: FakeVideo): void {
    for (const type of Object.keys(listeners)) delete listeners[type];
    channelVideo = v;
    (globalThis as unknown as { document: unknown }).document = {
      querySelectorAll: (sel: string) => (sel === 'video' ? [v] : []),
      addEventListener: (type: string, fn: (e: Event) => void) => {
        (listeners[type] ??= []).push(fn);
      },
    };
    (globalThis as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void) => {
      fn();
      return 0;
    };
    (globalThis as unknown as { setInterval: unknown }).setInterval = () => 0;
    adPolled('c');
  }

  beforeEach(() => {
    clearTrace();
    ivsAvailable = true;
    ivsPaused = false;
    hardFlushMock.mockClear();
    ivsPlay = mock(() => {});
  });

  afterEach(() => {
    (globalThis as unknown as { setTimeout: unknown }).setTimeout = realSetTimeout;
    (globalThis as unknown as { setInterval: unknown }).setInterval = realSetInterval;
    (globalThis as unknown as { document: unknown }).document = realDocument;
    setSystemTime();
  });

  function recoverActions(): string[] {
    return traceEntries()
      .filter((e) => e.cat === 'recover')
      .map((e) => e.ev);
  }

  it('escalates play ×3 → ivs-flush, then gives up, on a video that stays stuck', () => {
    video = makeVideo();
    installFakeDom(video);
    installObserver();

    video.dispatch('waiting');

    expect(recoverActions()).toEqual(['play', 'play', 'play', 'ivs-flush', 'gave-up']);
    expect(hardFlushMock).toHaveBeenCalledTimes(1);
    expect(ivsPlay).toHaveBeenCalledTimes(3);
    expect(video.play).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(88.7);
  });

  function pausedOnPurpose(): FakeVideo {
    ivsPaused = true;
    return makeVideo({ currentTime: 0, buffered: { length: 0, start: () => 0, end: () => 0 } });
  }

  it('leaves a player paused on purpose alone', () => {
    video = pausedOnPurpose();
    installFakeDom(video);
    installObserver();

    video.dispatch('waiting');

    expect(recoverActions()).toEqual([]);
    expect(ivsPlay).not.toHaveBeenCalled();
  });

  it('plays a parked element even with buffer ahead', () => {
    video = makeVideo({ buffered: { length: 1, start: () => 0, end: () => 96.7 } });
    installFakeDom(video);
    installObserver();

    video.dispatch('waiting');

    expect(recoverActions()[0]).toBe('play');
    expect(ivsPlay).toHaveBeenCalled();
  });

  it('stops the moment the element resumes playing', () => {
    video = makeVideo();
    ivsPlay = mock(() => {
      video.paused = false;
    });
    installFakeDom(video);
    installObserver();

    video.dispatch('waiting');

    expect(recoverActions()).toEqual(['play', 'settled']);
    expect(hardFlushMock).not.toHaveBeenCalled();
  });

  it('never touches a player that is only buffering (not paused)', () => {
    video = makeVideo({ paused: false });
    installFakeDom(video);
    installObserver();

    video.dispatch('waiting');

    expect(recoverActions()).toEqual([]);
    expect(ivsPlay).not.toHaveBeenCalled();
  });

  it('falls back to play() when the flush cannot drive IVS', async () => {
    ivsAvailable = false;
    video = makeVideo();
    installFakeDom(video);
    installObserver();

    video.dispatch('waiting');
    await Promise.resolve();
    await Promise.resolve();

    expect(recoverActions()).toEqual(['play', 'play', 'play', 'ivs-flush', 'gave-up']);
    expect(video.play).toHaveBeenCalledTimes(4);
  });

  function parkedVideo(): FakeVideo {
    return makeVideo({
      paused: false,
      currentTime: 1218.2,
      buffered: { length: 2, start: (i) => PARK[i]![0], end: (i) => PARK[i]![1] },
    });
  }

  it('leaves a stall to twitch once the ad polls have stopped', () => {
    video = makeVideo();
    installFakeDom(video);
    installObserver();
    setSystemTime(new Date(Date.now() + 60_000));

    video.dispatch('waiting');

    expect(recoverActions()).toEqual([]);
    expect(ivsPlay).not.toHaveBeenCalled();
  });

  it("leaves another channel's player alone during a break", () => {
    video = makeVideo();
    installFakeDom(video);
    installObserver();
    const featured = makeVideo();

    featured.dispatch('waiting');

    expect(recoverActions()).toEqual([]);
    expect(featured.play).not.toHaveBeenCalled();
  });

  it('gap-jumps a playhead parked before a hole during a seam window', () => {
    video = parkedVideo();
    installFakeDom(video);
    installObserver();

    video.dispatch('waiting');

    expect(video.currentTime).toBeCloseTo(1228.1);
    expect(recoverActions()).toEqual(['gap-jump', 'settled']);
    expect(ivsPlay).not.toHaveBeenCalled();
    expect(hardFlushMock).not.toHaveBeenCalled();
  });

  it('waits out a break that serves nothing live, then recovers once it does', () => {
    video = makeVideo();
    installFakeDom(video);
    installObserver();

    adPolled('c', false);
    video.dispatch('waiting');
    for (let i = 0; i < 4; i++) sample('c');
    expect(ivsPlay).not.toHaveBeenCalled();
    expect(hardFlushMock).not.toHaveBeenCalled();
    expect(recoverActions()).toEqual([]);

    adPolled('c', true);
    sample('c');
    expect(ivsPlay).toHaveBeenCalled();
  });

  it('arms one ladder no matter how many stall signals arrive during it', () => {
    video = makeVideo();
    installFakeDom(video);
    installObserver();
    ivsPlay = mock(() => {
      video.dispatch('waiting');
    });

    video.dispatch('waiting');

    expect(recoverActions()).toEqual(['play', 'play', 'play', 'ivs-flush', 'gave-up']);
    expect(ivsPlay).toHaveBeenCalledTimes(3);
    const stalls = traceEntries().filter((e) => e.cat === 'stall');
    expect(stalls.length).toBeGreaterThan(1);
    expect(stalls.filter((e) => e.data?.['armed'] === true)).toHaveLength(1);
  });

  it('resets escalation when the playhead advances, so it never reaches the flush', () => {
    video = makeVideo();
    installFakeDom(video);
    installObserver();
    ivsPlay = mock(() => {
      video.currentTime += 1.5;
    });

    video.dispatch('waiting');

    expect(recoverActions()).not.toContain('ivs-flush');
    expect(hardFlushMock).not.toHaveBeenCalled();
    expect(recoverActions().filter((e) => e === 'progress').length).toBeGreaterThan(0);
    expect(recoverActions().at(-1)).toBe('gave-up');
  });

  it('still flushes a stream that only crawls — barely moving is not recovering', () => {
    video = makeVideo();
    installFakeDom(video);
    installObserver();
    ivsPlay = mock(() => {
      video.currentTime += 0.05;
    });

    video.dispatch('waiting');

    expect(recoverActions()).toEqual(['play', 'play', 'play', 'ivs-flush', 'gave-up']);
    expect(recoverActions()).not.toContain('progress');
    expect(hardFlushMock).toHaveBeenCalledTimes(1);
  });

  it('releases the ladder when a step throws, so a later stall can still arm', () => {
    video = parkedVideo();
    installFakeDom(video);
    installObserver();
    Object.defineProperty(video, 'currentTime', {
      get: () => 1218.2,
      set: () => {
        throw new Error('InvalidStateError');
      },
    });

    video.dispatch('waiting');
    video.dispatch('waiting');

    expect(traceEntries().find((e) => e.ev === 'threw')).toBeDefined();
    const armed = traceEntries().filter((e) => e.cat === 'stall' && e.data?.['armed'] === true);
    expect(armed).toHaveLength(2);
  });

  function freezeEvents() {
    return traceEntries().filter((e) => e.cat === 'stall' && e.data?.['type'] === 'freeze');
  }

  it('arms the ladder when the sampler sees a starved playhead hold still', () => {
    video = makeVideo();
    installFakeDom(video);
    installObserver();

    sample('c');
    sample('c');
    expect(freezeEvents()).toHaveLength(0);
    sample('c');

    expect(freezeEvents()).toHaveLength(1);
    expect(recoverActions()[0]).toBe('play');
  });

  it('arms again when a freeze outlasts its ladder', () => {
    video = makeVideo();
    installFakeDom(video);
    installObserver();

    for (let i = 0; i < 3; i++) sample('c');
    expect(recoverActions().at(-1)).toBe('gave-up');
    sample('c');

    expect(freezeEvents().filter((e) => e.data?.['armed'] === true)).toHaveLength(2);
  });

  const ahead = (end: number) => ({ length: 1, start: () => 0, end: () => end });

  it('flushes an unpaused freeze with buffer ahead, which the player never sees', () => {
    video = makeVideo({ paused: false, buffered: ahead(96.7) });
    installFakeDom(video);
    installObserver();

    for (let i = 0; i < 3; i++) sample('c');

    expect(recoverActions()[0]).toBe('ivs-flush');
    expect(hardFlushMock).toHaveBeenCalledTimes(1);
    expect(ivsPlay).not.toHaveBeenCalled();
  });

  it('flushes a freeze once, then leaves the reloaded stream to play', () => {
    video = makeVideo({ paused: false, buffered: ahead(96.7) });
    installFakeDom(video);
    installObserver();
    let t = video.currentTime;
    let playing = false;
    Object.defineProperty(video, 'currentTime', {
      get: () => (playing ? (t += 1) : t),
      set: (x: number) => {
        t = x;
      },
    });
    hardFlushMock.mockImplementationOnce(() => {
      playing = true;
      t = 0;
      return Promise.resolve(true);
    });

    for (let i = 0; i < 3; i++) sample('c');

    expect(hardFlushMock).toHaveBeenCalledTimes(1);
    expect(recoverActions().at(-1)).toBe('settled');
  });

  it('leaves an unpaused freeze with nothing buffered to the player', () => {
    video = makeVideo({ paused: false });
    installFakeDom(video);
    installObserver();

    for (let i = 0; i < 3; i++) sample('c');

    expect(freezeEvents()).toHaveLength(1);
    expect(hardFlushMock).not.toHaveBeenCalled();
    expect(ivsPlay).not.toHaveBeenCalled();
  });

  it('leaves a pause during a break alone however long it holds', () => {
    video = pausedOnPurpose();
    installFakeDom(video);
    installObserver();

    for (let i = 0; i < 5; i++) sample('c');

    expect(freezeEvents()).toHaveLength(0);
    expect(recoverActions()).toEqual([]);
  });
});
