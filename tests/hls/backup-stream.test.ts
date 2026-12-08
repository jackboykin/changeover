import { describe, it, expect, mock, beforeEach, afterEach, setSystemTime, jest } from 'bun:test';
import type { GQLHeaders, StreamVariant } from '../../src/types';
import { BackupStreamManager } from '../../src/hls/backup-stream';
import type { UsherTarget } from '../../src/hls/usher';
import { clearTrace, traceEntries } from '../../src/trace';

const headers: GQLHeaders = {
  clientId: 'client-id',
  deviceId: 'device',
  authorization: 'OAuth token',
  integrity: null,
  version: null,
  session: null,
  accessTokenHash: null,
};

const variant: StreamVariant = {
  url: 'https://video-edge.example.com/1080p60.m3u8',
  resolution: '1920x1080',
  width: 1920,
  height: 1080,
  frameRate: 60,
  codecs: 'avc1.64002A,mp4a.40.2',
};

const BACKUP_MASTER = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002A"',
  'https://backup-edge.example.com/1080p60.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,FRAME-RATE=30.000,CODECS="avc1.4D401F"',
  'https://backup-edge.example.com/720p30.m3u8',
].join('\n');

const CLEAN_MEDIA = ['#EXTM3U', '#EXTINF:2.000,live', 'backup1.ts'].join('\n');
const STITCHED_MEDIA = ['#EXTM3U', '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"', 'ad.ts'].join('\n');

const channel = (channelName: string, usherParams = ''): UsherTarget => ({
  channelName,
  usherParams,
  isUsherV2: false,
});

let netFetch: typeof fetch;
const use = <F>(f: F): F => {
  netFetch = f as unknown as typeof fetch;
  return f;
};

function fakeNet(master = BACKUP_MASTER) {
  let body = CLEAN_MEDIA;
  let status = 200;
  let once: { body: string; status: number } | null = null;

  const f = mock((input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.includes('gql')) {
      return Promise.resolve(
        Response.json({ data: { streamPlaybackAccessToken: { signature: 'sig', value: 'tok' } } }),
      );
    }
    if (url.includes('usher')) {
      return Promise.resolve(new Response(master));
    }
    const one = once;
    once = null;
    return Promise.resolve(new Response(one?.body ?? body, { status: one?.status ?? status }));
  });

  use(f);
  return {
    fetch: f as unknown as typeof fetch,
    calls: () => f.mock.calls,
    mediaBody: (b: string, s = 200) => {
      body = b;
      status = s;
    },
    mediaOnce: (b: string, s: number) => {
      once = { body: b, status: s };
    },
  };
}

let mgr: BackupStreamManager;

beforeEach(() => {
  clearTrace();
  mgr = new BackupStreamManager(() => headers, ((input, init) => netFetch(input, init)) as typeof fetch);
});

afterEach(() => {
  mgr.release('streamer');
  setSystemTime();
});

const acquires = () =>
  traceEntries().filter((e) => e.ev === 'acquired' && e.data?.['flavor'] === 'popout').length;
const servingFlavor = () => traceEntries().findLast((e) => e.ev === 'serving')?.data?.['flavor'];

const poll = () => mgr.poll(channel('streamer', '?allow_source=true'), variant);

const expireCache = () => setSystemTime(new Date(Date.now() + 3_000));

const passBreak = () => setSystemTime(new Date(Date.now() + 60_000));

describe('sticky session', () => {
  it('acquires once and serves later polls from cache, off the network', async () => {
    const net = fakeNet();

    expect(await poll()).toBe(CLEAN_MEDIA);
    const fetches = net.calls().length;
    expect(await poll()).toBe(CLEAN_MEDIA);
    expect(await poll()).toBe(CLEAN_MEDIA);

    expect(acquires()).toBe(1);
    expect(net.calls().length).toBe(fetches);
  });

  it("mints backups signed out, so the account's ad break does not follow", async () => {
    const net = fakeNet();
    await poll();

    const sent = net
      .calls()
      .filter(([input]) => String(input).includes('gql'))
      .map(([, init]) => Object.keys(init?.headers ?? {}));
    expect(sent.length).toBeGreaterThan(0);
    for (const keys of sent) {
      expect(keys).toContain('Client-ID');
      expect(keys).not.toContain('Authorization');
      expect(keys).not.toContain('X-Device-Id');
      expect(keys).not.toContain('Client-Integrity');
    }
  });

  it('goes to the network when the cached copy has aged out', async () => {
    const net = fakeNet();
    await poll();
    const fetches = net.calls().length;
    expireCache();
    expect(await poll()).toBe(CLEAN_MEDIA);
    expect(net.calls().length).toBe(fetches + 1);
    expect(acquires()).toBe(1);
  });

  it('re-acquires after release (i.e. the channel went away)', async () => {
    fakeNet();
    await poll();
    mgr.release('streamer');
    await poll();
    expect(acquires()).toBe(2);
  });

  it('keeps the session across a break so the next one starts warm', async () => {
    fakeNet();
    await poll();
    passBreak();

    expect(await poll()).toBe(CLEAN_MEDIA);
    expect(acquires()).toBe(1);
  });

  it('re-acquires within the same poll when a parked session has aged out', async () => {
    const net = fakeNet();
    await poll();
    passBreak();

    net.mediaOnce('', 404);

    expect(await poll()).toBe(CLEAN_MEDIA);
    expect(acquires()).toBe(2);
  });

  it('opens both lines when the channel loads, so the first break acquires nothing', async () => {
    const net = fakeNet();
    mgr.warm(channel('streamer', '?allow_source=true'));
    await Bun.sleep(0);
    const warmed = net.calls().length;
    expect(
      traceEntries()
        .filter((e) => e.ev === 'acquired')
        .map((e) => e.data?.['flavor']),
    ).toEqual(['popout', 'autoplay']);

    passBreak();
    clearTrace();
    expect(await poll()).toBe(CLEAN_MEDIA);
    expect(acquires()).toBe(0);
    expect(net.calls().length).toBe(warmed + 1);
  });

  it('drops the session when the media playlist dies', async () => {
    const net = fakeNet();
    await poll();
    net.mediaBody('', 404);
    expireCache();
    expect(await poll()).toBeNull();

    net.mediaBody(CLEAN_MEDIA);
    passBreak();
    expect(await poll()).toBe(CLEAN_MEDIA);
  });
});

describe('variant matching', () => {
  it('picks the rendition matching the resolution and frame rate being played', async () => {
    const net = fakeNet();
    await poll();
    const calls = net.calls();
    expect(String(calls.at(-1)![0])).toBe('https://backup-edge.example.com/1080p60.m3u8');
  });

  it('falls back to the closest resolution by area', async () => {
    const net = fakeNet();
    const odd: StreamVariant = { ...variant, resolution: '1152x648', width: 1152, height: 648 };
    await mgr.poll(channel('streamer'), odd);
    const calls = net.calls();
    expect(String(calls.at(-1)![0])).toBe('https://backup-edge.example.com/720p30.m3u8');
  });
});

describe('regressions', () => {
  it('follows ABR to another rendition from the ladder it holds, without a token', async () => {
    const net = fakeNet();
    await poll();

    const smaller: StreamVariant = { ...variant, resolution: '1280x720', width: 1280, height: 720 };
    expect(await mgr.poll(channel('streamer'), smaller)).toBe(CLEAN_MEDIA);

    expect(acquires()).toBe(1);
    const calls = net.calls();
    expect(String(calls.at(-1)![0])).toBe('https://backup-edge.example.com/720p30.m3u8');
  });

  it('a switch that picks the playlist already served costs nothing', async () => {
    const net = fakeNet();
    const odd: StreamVariant = { ...variant, resolution: '1152x648', width: 1152, height: 648 };
    await mgr.poll(channel('streamer'), odd);
    const fetches = net.calls().length;

    const near: StreamVariant = { ...variant, resolution: '1024x576', width: 1024, height: 576 };
    expect(await mgr.poll(channel('streamer'), near)).toBe(CLEAN_MEDIA);
    expect(net.calls().length).toBe(fetches);
  });

  it('backs off per channel — a dead channel must not starve a live one', async () => {
    use(mock(() => Promise.resolve(new Response('', { status: 500 }))));
    expect(await mgr.poll(channel('dead'), variant)).toBeNull();

    fakeNet();
    expect(await mgr.poll(channel('healthy'), variant)).toBe(CLEAN_MEDIA);
  });
});

describe('flavor tiering (source quality first, android floor)', () => {
  const WEB_MASTER = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=2560x1440,FRAME-RATE=60.000,CODECS="hev1.1.6.L150"',
    'https://web-edge.example.com/1440p60.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002A"',
    'https://web-edge.example.com/1080p60.m3u8',
  ].join('\n');
  const ANDROID_MASTER = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002A"',
    'https://backup-edge.example.com/1080p60.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,FRAME-RATE=30.000,CODECS="avc1.4D401F"',
    'https://backup-edge.example.com/720p30.m3u8',
  ].join('\n');

  const target1440: StreamVariant = {
    url: 'x',
    resolution: '2560x1440',
    width: 2560,
    height: 1440,
    frameRate: 60,
    codecs: 'hev1.1.6.L150',
  };

  function tieredNet(slowMs: Record<string, number> = {}) {
    const ads = new Set<string>();
    const f = mock((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('gql')) {
        const flavor = (JSON.parse(String(init?.body)) as { variables: { playerType: string } }).variables
          .playerType;
        const token = Response.json({
          data: { streamPlaybackAccessToken: { signature: 's', value: flavor } },
        });
        return Bun.sleep(slowMs[flavor] ?? 0).then(() => token);
      }
      if (url.includes('usher')) {
        return Promise.resolve(new Response(url.includes('token=popout') ? WEB_MASTER : ANDROID_MASTER));
      }
      const flavor = url.includes('web-edge') ? 'popout' : 'autoplay';
      return Promise.resolve(new Response(ads.has(flavor) ? STITCHED_MEDIA : CLEAN_MEDIA));
    });
    use(f);
    return { ads, calls: () => f.mock.calls.map(([input]) => String(input)) };
  }

  const matched = (flavor: string) =>
    traceEntries().filter((e) => e.ev === 'variant-match' && e.data?.['flavor'] === flavor);
  const poll1440 = () => mgr.poll(channel('streamer'), target1440);

  it('keeps source quality: a clean popout (web) wins', async () => {
    tieredNet();
    expect(await poll1440()).toBe(CLEAN_MEDIA);

    expect(servingFlavor()).toBe('popout');
    expect(matched('popout').map((e) => [e.data?.['chosen'], e.data?.['exact']])).toEqual([
      ['2560x1440', true],
    ]);
  });

  it('falls to the android floor while popout carries a guest preroll', async () => {
    tieredNet().ads.add('popout');
    expect(await poll1440()).toBe(CLEAN_MEDIA);

    expect(servingFlavor()).toBe('autoplay');
    expect(matched('autoplay').map((e) => [e.data?.['chosen'], e.data?.['exact']])).toEqual([
      ['1920x1080', false],
    ]);
  });

  it.each([
    ['later in the same break', expireCache],
    ['at the next break', passBreak],
  ])("returns to source quality %s once popout's own ad ends", async (_when, later) => {
    const { ads } = tieredNet();
    ads.add('popout');
    await poll1440();
    ads.delete('popout');
    later();

    expect(await poll1440()).toBe(CLEAN_MEDIA);
    expect(servingFlavor()).toBe('popout');
    expect(acquires()).toBe(1);
  });

  it('opens every line at once rather than one after another', async () => {
    const net = tieredNet();
    net.ads.add('popout');
    await poll1440();
    expect(
      net
        .calls()
        .slice(0, 2)
        .every((url) => url.includes('gql')),
    ).toBe(true);
  });

  it('a faster floor never beats a clean, slower popout', async () => {
    tieredNet({ popout: 5 });
    await poll1440();
    expect(servingFlavor()).toBe('popout');
  });
});

describe('failure handling', () => {
  it('returns null and backs off when the token cannot be fetched', async () => {
    const dead = use(mock(() => Promise.resolve(new Response('', { status: 500 }))));
    expect(await mgr.poll(channel('streamer'), variant)).toBeNull();

    const before = dead.mock.calls.length;
    expect(await mgr.poll(channel('streamer'), variant)).toBeNull();
    expect(dead.mock.calls.length).toBe(before);
  });

  it('survives a throwing fetch', async () => {
    use(mock(() => Promise.reject(new Error('network down'))));
    expect(await mgr.poll(channel('streamer'), variant)).toBeNull();
  });

  it('returns null when the backup master has no usable variants', async () => {
    use((input: RequestInfo | URL) => {
      if (String(input).includes('gql')) {
        return Promise.resolve(
          Response.json({ data: { streamPlaybackAccessToken: { signature: 's', value: 't' } } }),
        );
      }
      return Promise.resolve(new Response('#EXTM3U'));
    });

    expect(await mgr.poll(channel('streamer'), variant)).toBeNull();
  });
});

describe('deadlines', () => {
  const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };

  // Tokens answer after `ms`, except the `hung` flavor's, which answers only by aborting.
  function slowNet(ms: number, hung = '') {
    use((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('gql')) {
        const flavor = (JSON.parse(String(init?.body)) as { variables: { playerType: string } }).variables
          .playerType;
        const token = Response.json({ data: { streamPlaybackAccessToken: { signature: 's', value: 't' } } });
        return new Promise((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal!.reason as Error);
          });
          if (flavor !== hung) setTimeout(resolve, ms, token);
        });
      }
      if (url.includes('usher')) return Promise.resolve(new Response(BACKUP_MASTER));
      return Promise.resolve(new Response(CLEAN_MEDIA));
    });
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('ends a hung flavor at its fetch timeout, so the next one wins', async () => {
    slowNet(0, 'popout');
    const first = poll();
    jest.advanceTimersByTime(1000);
    expect(await first).toBeNull();

    jest.advanceTimersByTime(10_000);
    await settle();
    expect(await poll()).toBe(CLEAN_MEDIA);
    expect(servingFlavor()).toBe('autoplay');
  });

  it('leaves a held session unfetched between breaks', async () => {
    slowNet(0);
    const first = poll();
    jest.advanceTimersByTime(0);
    await settle();
    expect(await first).toBe(CLEAN_MEDIA);

    const inner = netFetch;
    let fetches = 0;
    use(((input, init) => {
      fetches++;
      return inner(input, init);
    }) as typeof fetch);
    jest.advanceTimersByTime(3000);
    await settle();
    expect(fetches).toBeGreaterThan(0);

    jest.advanceTimersByTime(10_000);
    await settle();
    const settled = fetches;
    jest.advanceTimersByTime(600_000);
    await settle();
    expect(fetches).toBe(settled);
  });

  it('answers a slow acquire with nothing, then serves its result on a later poll', async () => {
    slowNet(1500);
    const first = poll();
    jest.advanceTimersByTime(1000);
    expect(await first).toBeNull();

    jest.advanceTimersByTime(1000);
    await settle();
    expect(await poll()).toBe(CLEAN_MEDIA);
    expect(acquires()).toBe(1);
  });
});

describe('rendition choice', () => {
  const DUAL = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002A"',
    'https://backup-edge.example.com/1080p60.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="hev1.1.6.L150"',
    'https://backup-edge.example.com/1080p60_hevc.m3u8',
  ].join('\n');

  it('keeps the requested video codec when a ladder carries both at one size', async () => {
    fakeNet(DUAL);
    await mgr.poll(channel('streamer'), { ...variant, codecs: 'hev1.1.6.L150,mp4a.40.2' });
    expect(mgr.served('streamer')?.codecs).toBe('hev1.1.6.L150');

    mgr.release('streamer');
    await mgr.poll(channel('streamer'), variant);
    expect(mgr.served('streamer')?.codecs).toBe('avc1.64002A');
  });
});
