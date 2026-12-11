import { describe, it, expect, mock, beforeEach, afterEach, setSystemTime } from 'bun:test';

interface FakeVideo {
  paused: boolean;
  ended: boolean;
  currentTime: number;
  readyState: number;
  buffered: { length: number; start: (i: number) => number; end: (i: number) => number };
}

interface Fake {
  video: FakeVideo;
  state: string;
  held: boolean;
  lowLatency: boolean;
  duration: number;
  play: ReturnType<typeof mock>;
}

let fake: Fake;
let ivs: Record<string, unknown> | null = null;
let onError: (() => void) | null = null;
const hardFlushMock = mock(() => Promise.resolve(true));

await mock.module('../../src/player/player', () => ({
  hardFlush: hardFlushMock,
  *players() {
    const f = fake;
    // One player object per fake, as twitch keeps one per element.
    ivs ??= {
      getState: () => fake.state,
      isPaused: () => fake.held,
      isLiveLowLatency: () => fake.lowLatency,
      getDuration: () => fake.duration,
      play: () => {
        fake.play();
      },
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'PlayerError') onError = fn;
      },
    };
    yield { video: f.video, channel: 'c', ivs };
  },
}));

const { liveTarget, learn, backlogPast, adPolled, inSeam, tick } = await import('../../src/player/observer');
const { clearTrace, traceEntries } = await import('../../src/trace');

function ranges(...rs: Array<[number, number]>): FakeVideo['buffered'] {
  return { length: rs.length, start: (i) => rs[i]![0], end: (i) => rs[i]![1] };
}

function makeFake(over: Partial<FakeVideo> = {}, rest: Partial<Fake> = {}): Fake {
  return {
    video: {
      paused: false,
      ended: false,
      currentTime: 50,
      readyState: 3,
      buffered: ranges([20, 51.7]),
      ...over,
    },
    state: 'Playing',
    held: false,
    lowLatency: true,
    duration: Infinity,
    play: mock(() => {}),
    ...rest,
  };
}

function actions(): string[] {
  return traceEntries()
    .filter((e) => e.cat === 'recover')
    .map((e) => e.ev);
}

describe('liveTarget', () => {
  const prior = () => ({ mean: 1.7, dev: 0.5 });
  const PARK: [number, number][] = [
    [0, 1218.2],
    [1228.0, 1242.0],
  ];

  it('takes a backlog to its newest seconds', () => {
    expect(liveTarget([[50, 88.3]], 59.1, prior())).toBeCloseTo(86.6);
  });

  it('leaves a player near live alone, through the swing of a segment arriving', () => {
    expect(liveTarget([[50, 62]], 59.1, prior())).toBeNull();
    expect(liveTarget([[50, 62.03]], 59.1, { mean: 0.89, dev: 0.3 })).toBeNull();
    expect(liveTarget([], 42, prior())).toBeNull();
  });

  it('learns that a slow connection needs more, and stops calling it backlog', () => {
    const hold = prior();
    for (let i = 0; i < 30; i++) learn(hold, 3.5 + (i % 2) * 0.5);
    expect(hold.mean).toBeCloseTo(3.75, 0);
    expect(liveTarget([[50, 64.6]], 59.1, hold)).toBeNull();
    expect(backlogPast(hold)).toBeLessThan(9);
  });

  it('keeps the backlog of a player that is not low latency', () => {
    expect(liveTarget([[50, 88.3]], 59.1, null)).toBeNull();
  });

  it('takes a playhead parked before a hole past it', () => {
    expect(liveTarget(PARK, 1218.2, null)).toBeCloseTo(1228.1);
    expect(liveTarget(PARK, 1220, null)).toBeCloseTo(1228.1);
    expect(liveTarget(PARK, 1218.2, prior())).toBeCloseTo(1240.3);
  });

  it('never skips data a decoder could still play, or jumps with nothing ahead', () => {
    expect(liveTarget([[0, 1220.0], PARK[1]!], 1218.2, null)).toBeNull();
    expect(liveTarget([PARK[0]!], 1218.2, prior())).toBeNull();
  });

  it('ignores sub-frame holes and never lands past the data', () => {
    expect(
      liveTarget(
        [
          [0, 100.0],
          [100.05, 101.0],
        ],
        100.0,
        prior(),
      ),
    ).toBeNull();
    expect(
      liveTarget(
        [
          [0, 10],
          [20.0, 20.05],
        ],
        10,
        prior(),
      )!,
    ).toBeLessThanOrEqual(20.05);
  });
});

describe('tick', () => {
  beforeEach(() => {
    clearTrace();
    hardFlushMock.mockClear();
    ivs = null;
  });

  afterEach(() => {
    setSystemTime();
  });

  it('jumps a player that came back from a stall behind live', () => {
    fake = makeFake({ currentTime: 0.9, buffered: ranges([0.05, 9.22]) });
    tick();
    expect(fake.video.currentTime).toBeCloseTo(7.52);
    expect(actions()).toEqual(['jump']);
  });

  it('leaves a player paused on purpose, a vod and a rebuffer alone', () => {
    fake = makeFake({ paused: true, currentTime: 0.9, buffered: ranges([0.05, 9.22]) }, { held: true });
    tick();
    fake = makeFake({ currentTime: 0.9, buffered: ranges([0.05, 9.22]) }, { duration: 3600 });
    tick();
    fake = makeFake({ buffered: ranges([20, 50.01]) }, { state: 'Buffering' });
    for (let i = 0; i < 6; i++) tick();
    fake = makeFake({ paused: true, buffered: ranges([20, 53]) }, { state: 'Buffering' });
    for (let i = 0; i < 6; i++) tick();
    expect(actions()).toEqual([]);
  });

  it('widens what counts as backlog when a jump is followed by a rebuffer', () => {
    fake = makeFake({ currentTime: 0.9, buffered: ranges([0.05, 9.22]) });
    tick();
    fake.state = 'Buffering';
    tick();
    fake = {
      ...fake,
      state: 'Playing',
      video: { ...fake.video, currentTime: 20, buffered: ranges([0, 26.5]) },
    };
    tick();
    expect(actions()).toEqual(['jump']);
  });

  it('never touches an element paused without the player knowing, as an extension pauses autoplay', () => {
    fake = makeFake();
    tick();
    fake.video.paused = true;
    fake.video.currentTime = 0.9;
    fake.video.buffered = ranges([0.05, 9.22]);
    for (let i = 0; i < 6; i++) tick();
    expect(actions()).toEqual([]);
  });

  it('reloads a player frozen over data it says it is playing', () => {
    fake = makeFake();
    for (let i = 0; i < 4; i++) tick();
    expect(actions()).toEqual(['reload']);
    expect(hardFlushMock).toHaveBeenCalledTimes(1);
  });

  it('reloads a player that died after playing, backing off until it plays again', () => {
    const t0 = Date.now();
    const at = (ms: number) => setSystemTime(new Date(t0 + ms));
    fake = makeFake();
    tick();
    fake.state = 'Idle';
    fake.held = true;
    fake.video.paused = true;
    fake.video.buffered = ranges();
    onError!();
    for (let s = 0; s <= 14; s++) {
      at(s * 1000);
      tick();
    }
    expect(hardFlushMock).toHaveBeenCalledTimes(4);
  });

  it('never reloads during a break that serves nothing live', () => {
    fake = makeFake();
    tick();
    adPolled('c', false);
    fake.state = 'Idle';
    onError!();
    for (let i = 0; i < 5; i++) tick();
    expect(hardFlushMock).not.toHaveBeenCalled();
  });

  it('holds a break open through a pause on purpose, then ends it 30s after the resume', () => {
    const t0 = Date.now();
    const at = (ms: number) => setSystemTime(new Date(t0 + ms));
    fake = makeFake({ paused: true, buffered: ranges() }, { held: true });

    at(0);
    adPolled('c');
    for (let s = 1; s <= 120; s++) {
      at(s * 1000);
      tick();
    }
    fake.held = false;
    fake.video.paused = false;
    expect(inSeam('c')).toBe(true);

    at(151_000);
    tick();
    expect(inSeam('c')).toBe(false);
  });
});
