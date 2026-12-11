import { describe, it, expect, beforeEach, mock } from 'bun:test';
import type { GQLHeaders } from '../../src/types';

let flushes = 0;
const switches: string[] = [];
let switchable = false;
let handBacks = 0;
const adPolls: string[] = [];
const expired = new Set<string>();
const seamed = new Set<string>();

await mock.module('../../src/player/player', () => ({
  hardFlush: () => {
    flushes++;
    return Promise.resolve(true);
  },
  switchRendition: (_channel: string, to: { codecs: string }) => {
    switches.push(to.codecs);
    return switchable ? { prev: { name: '1440p60' }, wasAuto: false } : null;
  },
  handBack: () => handBacks++,
}));

await mock.module('../../src/player/observer', () => ({
  adPolled: (channel: string, live = true) => {
    seamed.add(channel);
    adPolls.push(`${channel}${live ? '' : ' starved'}`);
  },
  inSeam: (channel: string) => seamed.has(channel) && !expired.has(channel),
}));

const { M3U8Processor, markAdSegments, liveNumbered } = await import('../../src/hls/m3u8-processor');
const { traceEntries, clearTrace } = await import('../../src/trace');
const { fromLiveEdge } = await import('../../src/hls/m3u8-parser');

const headers: GQLHeaders = {
  clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
  deviceId: null,
  authorization: null,
  integrity: null,
  version: null,
  session: null,
  accessTokenHash: null,
};

const MASTER_URL = 'https://usher.ttvnw.net/api/channel/hls/testchannel.m3u8?allow_source=true';
const AVC_URL = 'https://video-edge.example.com/1080p60.m3u8';
const HEVC_URL = 'https://video-edge.example.com/1440p60.m3u8';

const AVC_MASTER = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002A,mp4a.40.2"',
  AVC_URL,
].join('\n');
const HEVC_MASTER = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,FRAME-RATE=60.000,CODECS="hev1.1.6.L153.B0,mp4a.40.2"',
  HEVC_URL,
].join('\n');

const CLEAN = ['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:100', '#EXTINF:2.000,live', 'live1.ts'].join('\n');
const AD = [
  '#EXTM3U',
  '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",X-TV-TWITCH-AD-URL="https://tracker.example/beacon"',
  '#EXTINF:2.000,',
  'ad1.ts',
  '#EXTINF:2.000,live',
  'live1.ts',
].join('\n');
const BACKUP = ['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:5000', '#EXTINF:2.000,live', 'backup1.ts'].join('\n');

const DISCONTINUITY = '#EXT-X-DISCONTINUITY';

function backupFetch(mediaBody = BACKUP, master = AVC_MASTER): typeof fetch {
  return mock((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('gql')) {
      return Promise.resolve(
        Response.json({ data: { streamPlaybackAccessToken: { signature: 'sig', value: 'tok' } } }),
      );
    }
    if (url.includes('usher')) return Promise.resolve(new Response(master));
    return Promise.resolve(new Response(mediaBody));
  }) as unknown as typeof fetch;
}

const deadFetch = mock(() => Promise.resolve(new Response('', { status: 500 }))) as unknown as typeof fetch;

function makeProcessor(f: typeof fetch) {
  return new M3U8Processor(() => headers, f);
}

function decisions() {
  return traceEntries().filter((e) => e.cat === 'poll' && e.ev === 'decision');
}

beforeEach(() => {
  clearTrace();
  flushes = 0;
  switches.length = 0;
  switchable = false;
  handBacks = 0;
  adPolls.length = 0;
  expired.clear();
  seamed.clear();
});

describe('clean playback', () => {
  it('passes a clean playlist through untouched and reloads nothing', async () => {
    const proc = makeProcessor(deadFetch);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    const out = await proc.handleMediaPlaylist(AVC_URL, CLEAN);

    expect(out).toBe(CLEAN);
    expect(flushes).toBe(0);
    expect(adPolls).toEqual([]);
    expect(decisions()[0]!.data).toMatchObject({ inAd: false });
  });

  it('drops the multi-format ad cue that opens a picture-by-picture ad panel', async () => {
    const proc = makeProcessor(deadFetch);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    const cued = CLEAN.replace(
      '#EXTINF',
      '#EXT-X-DATERANGE:ID="maf-ad-1",CLASS="twitch-maf-ad",PLANNED-DURATION=60.000\n#EXTINF',
    );

    expect(await proc.handleMediaPlaylist(AVC_URL, cued)).toBe(CLEAN);
  });

  it('serves the master untouched', () => {
    const proc = makeProcessor(deadFetch);
    expect(proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER)).toBe(HEVC_MASTER);
  });

  it('ignores a media playlist for an unknown channel', async () => {
    const proc = makeProcessor(deadFetch);
    expect(await proc.handleMediaPlaylist(AVC_URL, AD)).toBe(AD);
  });
});

describe('ad break substitutes the raw backup', () => {
  it('serves the raw backup on AVC', async () => {
    const proc = makeProcessor(backupFetch());
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    await proc.handleMediaPlaylist(AVC_URL, CLEAN);

    expect(await proc.handleMediaPlaylist(AVC_URL, AD)).toBe(BACKUP);
  });

  it('returns to live untouched on an AVC break, with no flush', async () => {
    const proc = makeProcessor(backupFetch());
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    await proc.handleMediaPlaylist(AVC_URL, CLEAN);
    await proc.handleMediaPlaylist(AVC_URL, AD);

    const back = await proc.handleMediaPlaylist(AVC_URL, CLEAN);
    expect(back).toBe(CLEAN);
    expect(flushes).toBe(0);
  });
});

describe('live numbering', () => {
  const seqs = (media: number, live: number, body: string) =>
    ['#EXTM3U', `#EXT-X-MEDIA-SEQUENCE:${media}`, `#EXT-X-TWITCH-LIVE-SEQUENCE:${live}`, body].join('\n');
  const STITCHED = '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"\n#EXTINF:2.002,live\nlive1.ts';
  const SEG = '#EXTINF:2.002,live\nlive1.ts';

  it('shows the player one numbering across the swap in and out', async () => {
    const proc = makeProcessor(backupFetch(seqs(10121, 10121, SEG)));
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);

    expect(await proc.handleMediaPlaylist(AVC_URL, seqs(10123, 10119, SEG))).toBe(seqs(10119, 10119, SEG));
    expect(await proc.handleMediaPlaylist(AVC_URL, seqs(10124, 10120, STITCHED))).toBe(
      seqs(10121, 10121, SEG),
    );
    expect(await proc.handleMediaPlaylist(AVC_URL, seqs(10130, 10122, SEG))).toBe(seqs(10122, 10122, SEG));
  });

  it('ignores a LIVE-SEQUENCE that only appears after the ads', () => {
    const inline = ['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:10840', '#EXTINF:2.000,', 'ad1.ts'];
    const text = [...inline, '#EXT-X-TWITCH-LIVE-SEQUENCE:10906', SEG].join('\n');
    expect(liveNumbered(text)).toBe(text);
    expect(liveNumbered(BACKUP)).toBe(BACKUP);
  });
});

describe('fromLiveEdge', () => {
  const window = (first: number, count: number) => [
    '#EXTM3U',
    `#EXT-X-MEDIA-SEQUENCE:${first}`,
    `#EXT-X-TWITCH-LIVE-SEQUENCE:${first}`,
    ...Array.from({ length: count }, (_, i) => [
      `#EXT-X-PROGRAM-DATE-TIME:2026-12-08T13:00:${String(10 + 2 * (first + i - 100)).padStart(2, '0')}.000Z`,
      '#EXTINF:2.000,live',
      `s${first + i}.ts`,
    ]).flat(),
    '#EXT-X-TWITCH-PREFETCH:next.ts',
  ];

  it('hands a starved player only the newest segments, numbered where they sit', () => {
    expect(fromLiveEdge(window(100, 6).join('\n'))).toBe([...window(103, 3)].join('\n'));
  });

  it('leaves a short playlist whole', () => {
    const text = window(100, 3).join('\n');
    expect(fromLiveEdge(text)).toBe(text);
  });
});

describe('codec seam (flush at the return)', () => {
  it('flushes after an HEVC break served from an AVC backup', async () => {
    const proc = makeProcessor(backupFetch());
    proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);
    await proc.handleMediaPlaylist(HEVC_URL, AD);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);

    expect(flushes).toBe(1);
  });

  it('hands a seam to the player as a rendition switch, and hands it back with no reload', async () => {
    switchable = true;
    const proc = makeProcessor(backupFetch());
    proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);
    await proc.handleMediaPlaylist(HEVC_URL, AD);
    await proc.handleMediaPlaylist(HEVC_URL, AD);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);

    expect(switches).toEqual(['avc1.64002A,mp4a.40.2']);
    expect(handBacks).toBe(1);
    expect(flushes).toBe(0);
  });

  it('leaves an HEVC break served from an HEVC backup alone', async () => {
    const proc = makeProcessor(backupFetch(BACKUP, HEVC_MASTER));
    proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);
    expect(await proc.handleMediaPlaylist(HEVC_URL, AD)).toBe(BACKUP);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);

    expect(flushes).toBe(0);
  });

  it('flushes after an HEVC pre-roll served from an AVC backup', async () => {
    const proc = makeProcessor(backupFetch());
    proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);
    await proc.handleMediaPlaylist(HEVC_URL, AD);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);

    expect(flushes).toBe(1);
  });
});

describe('ad break bookkeeping', () => {
  it('tells the observer about each poll of a break, through the one that ends it', async () => {
    const proc = makeProcessor(deadFetch);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    await proc.handleMediaPlaylist(AVC_URL, AD);
    await proc.handleMediaPlaylist(AVC_URL, AD);
    await proc.handleMediaPlaylist(AVC_URL, CLEAN);
    await proc.handleMediaPlaylist(AVC_URL, CLEAN);
    expect(adPolls).toEqual(['testchannel', 'testchannel starved', 'testchannel starved', 'testchannel']);
  });
});

describe('ad break while its backup is still in flight', () => {
  it('keeps the break open for a second poll that lands first', async () => {
    const slow = mock((input: RequestInfo | URL) =>
      Bun.sleep(5).then(() => backupFetch()(input)),
    ) as unknown as typeof fetch;
    const proc = makeProcessor(slow);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);

    await Promise.all([proc.handleMediaPlaylist(AVC_URL, AD), proc.handleMediaPlaylist(AVC_URL, AD)]);

    expect(traceEntries().filter((e) => e.ev === 'expired')).toEqual([]);
    expect(traceEntries().filter((e) => e.cat === 'break' && e.ev === 'start')).toHaveLength(1);
  });
});

describe('ad break with no backup available', () => {
  it('serves the original with ad segments marked, never a discontinuity', async () => {
    const proc = makeProcessor(deadFetch);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    await proc.handleMediaPlaylist(AVC_URL, CLEAN);

    const out = await proc.handleMediaPlaylist(AVC_URL, AD);
    expect(proc.adSegments().has('ad1.ts')).toBe(true);
    expect(proc.adSegments().has('live1.ts')).toBe(false);
    expect(out).toContain('live1.ts');
    expect(out).not.toContain(DISCONTINUITY);
    expect(out).toContain('https://twitch.tv');

    expect(decisions()[1]!.data).toMatchObject({
      inAd: true,
      backup: { hit: false },
      markedSegments: 1,
    });
  });

  it('forgets the marked segments once the break ends', async () => {
    const proc = makeProcessor(deadFetch);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    await proc.handleMediaPlaylist(AVC_URL, AD);
    await proc.handleMediaPlaylist(AVC_URL, CLEAN);
    expect([...proc.adSegments()]).toEqual([]);
  });

  it("keeps each channel's marked segments to its own break", async () => {
    const OTHER_URL = 'https://video-edge.example.com/other/1080p60.m3u8';
    const proc = makeProcessor(deadFetch);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    proc.handleMasterPlaylist(
      MASTER_URL.replace('testchannel', 'other'),
      AVC_MASTER.replace(AVC_URL, OTHER_URL),
    );
    await proc.handleMediaPlaylist(AVC_URL, AD);
    await proc.handleMediaPlaylist(OTHER_URL, AD.replace('ad1.ts', 'ad2.ts'));
    expect([...proc.adSegments()].toSorted()).toEqual(['ad1.ts', 'ad2.ts']);

    await proc.handleMediaPlaylist(AVC_URL, CLEAN);
    expect([...proc.adSegments()]).toEqual(['ad2.ts']);

    expired.add('other');
    expect([...proc.adSegments()]).toEqual([]);
  });

  it('recovers the backup mid-break after an earlier miss (once backoff clears)', async () => {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;

    let live = false;
    const flaky = mock((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('gql')) {
        return live
          ? Promise.resolve(
              Response.json({ data: { streamPlaybackAccessToken: { signature: 's', value: 't' } } }),
            )
          : Promise.resolve(new Response('', { status: 500 }));
      }
      if (url.includes('usher')) return Promise.resolve(new Response(AVC_MASTER));
      return Promise.resolve(new Response(live ? BACKUP : '', { status: live ? 200 : 500 }));
    }) as unknown as typeof fetch;

    try {
      const proc = makeProcessor(flaky);
      proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);
      await proc.handleMediaPlaylist(HEVC_URL, CLEAN);

      const p1 = await proc.handleMediaPlaylist(HEVC_URL, AD);
      expect(p1).toContain('live1.ts');

      now += 60_000;
      live = true;
      expect(await proc.handleMediaPlaylist(HEVC_URL, AD)).toBe(BACKUP);
    } finally {
      Date.now = realNow;
    }
  });
});

describe('a backup landing after misses', () => {
  const WINDOW = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:500',
    ...[0, 1, 2, 3, 4, 5].flatMap((i) => ['#EXTINF:2.000,live', `b${500 + i}.ts`]),
  ].join('\n');
  const AD_ONLY = ['#EXTM3U', '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"', '#EXTINF:2.000,', 'ad1.ts'].join(
    '\n',
  );

  async function missThenHit(missed: string): Promise<string> {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    let up = false;
    const flaky = mock((input: RequestInfo | URL) => {
      const url = String(input);
      if (!up) return Promise.resolve(new Response('', { status: 500 }));
      if (url.includes('gql')) {
        return Promise.resolve(
          Response.json({ data: { streamPlaybackAccessToken: { signature: 's', value: 't' } } }),
        );
      }
      if (url.includes('usher')) return Promise.resolve(new Response(AVC_MASTER));
      return Promise.resolve(new Response(WINDOW));
    }) as unknown as typeof fetch;
    try {
      const proc = makeProcessor(flaky);
      proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
      await proc.handleMediaPlaylist(AVC_URL, missed);
      now += 60_000;
      up = true;
      return await proc.handleMediaPlaylist(AVC_URL, missed);
    } finally {
      Date.now = realNow;
    }
  }

  it('joins at the live edge after a miss, whatever live the miss carried', async () => {
    expect(await missThenHit(AD_ONLY)).toBe(fromLiveEdge(WINDOW));
    expect(await missThenHit(AD)).toBe(fromLiveEdge(WINDOW));
  });
});

describe('regressions', () => {
  it("keeps the viewer's playlists handled after a second player loads the channel", async () => {
    const proc = makeProcessor(backupFetch());
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);

    expect(await proc.handleMediaPlaylist(AVC_URL, AD)).toContain('backup1.ts');
  });

  it('keeps break state across a master re-fetch, so the HEVC flush still fires', async () => {
    const proc = makeProcessor(backupFetch());
    proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);

    const inBreak = await proc.handleMediaPlaylist(HEVC_URL, AD);
    expect(inBreak).toContain('backup1.ts');

    proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);

    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);
    expect(flushes).toBe(1);
  });

  it('lets a break expire with its window, handing nothing back on a later return', async () => {
    const proc = makeProcessor(backupFetch());
    proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);
    await proc.handleMediaPlaylist(HEVC_URL, AD);

    expired.add('testchannel');
    proc.handleMasterPlaylist(MASTER_URL, HEVC_MASTER);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);
    expect(flushes).toBe(0);
  });

  it('latches the seam when ABR climbs into HEVC mid-break', async () => {
    const HEVC_MIXED = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002A"',
      AVC_URL,
      '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,FRAME-RATE=60.000,CODECS="hev1.1.6.L153.B0"',
      HEVC_URL,
    ].join('\n');

    const proc = makeProcessor(backupFetch());
    proc.handleMasterPlaylist(MASTER_URL, HEVC_MIXED);
    await proc.handleMediaPlaylist(AVC_URL, CLEAN);
    await proc.handleMediaPlaylist(AVC_URL, AD);
    await proc.handleMediaPlaylist(HEVC_URL, AD);
    await proc.handleMediaPlaylist(HEVC_URL, CLEAN);

    expect(flushes).toBe(1);
  });

  it('blanks an ad prefetch, which the player fetches before any #EXTINF', async () => {
    const AD_PREFETCH = [
      '#EXTM3U',
      '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"',
      '#EXTINF:2.000,',
      'ad1.ts',
      '#EXT-X-TWITCH-PREFETCH:https://cdn.example/adsquared/ad-next.ts',
    ].join('\n');

    const proc = makeProcessor(deadFetch);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    const out = await proc.handleMediaPlaylist(AVC_URL, AD_PREFETCH);

    expect(out).not.toContain('ad-next.ts');
    expect(proc.adSegments().has('https://cdn.example/adsquared/ad-next.ts')).toBe(true);
  });

  it('leaves the live prefetch in the tail of a break alone', async () => {
    const TAIL = [
      '#EXTM3U',
      '#EXT-X-DATERANGE:ID="source-1",CLASS="twitch-stream-source",X-TV-TWITCH-STREAM-SOURCE="Amazon"',
      '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"',
      '#EXTINF:2.000,Amazon|1',
      'ad1.ts',
      '#EXT-X-DATERANGE:ID="source-2",CLASS="twitch-stream-source",X-TV-TWITCH-STREAM-SOURCE="live"',
      '#EXTINF:2.000,live',
      'live1.ts',
      '#EXT-X-TWITCH-PREFETCH:https://video-edge.example/live2.ts',
    ].join('\n');

    const proc = makeProcessor(deadFetch);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    const out = await proc.handleMediaPlaylist(AVC_URL, TAIL);

    expect(out).toContain('#EXT-X-TWITCH-PREFETCH:https://video-edge.example/live2.ts');
    expect([...proc.adSegments()]).toEqual(['ad1.ts']);
  });

  it('catches an ad segment tagged ,live by its ad-CDN url', async () => {
    const SNEAKY = [
      '#EXTM3U',
      '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"',
      '#EXTINF:2.000,live',
      'https://cdn.example/adsquared/sneaky.ts',
      '#EXTINF:2.000,live',
      'https://video-edge.example/real.ts',
    ].join('\n');

    const proc = makeProcessor(deadFetch);
    proc.handleMasterPlaylist(MASTER_URL, AVC_MASTER);
    await proc.handleMediaPlaylist(AVC_URL, SNEAKY);

    expect(proc.adSegments().has('https://cdn.example/adsquared/sneaky.ts')).toBe(true);
    expect(proc.adSegments().has('https://video-edge.example/real.ts')).toBe(false);
  });
});

describe('markAdSegments', () => {
  it('neutralizes every ad beacon URL and the verification scripts, nothing else', () => {
    const line =
      '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",DURATION=30.301,' +
      'X-TV-TWITCH-AD-UNMUTE-URL="https://a.example/u",X-TV-TWITCH-AD-POD-LENGTH="1",' +
      'X-TV-TWITCH-AD-TRACKING-START="https://b.example/s?x=1",X-TV-TWITCH-AD-CREATIVE-VIEW="http://c.example/v",' +
      'X-TV-TWITCH-AD-ADVERIFICATIONS="eyJWZXJpZmljYXRpb24iOltdfQ=="';
    const { text } = markAdSegments(AD.replace(/^#EXT-X-DATERANGE.*$/mu, line), new Set<string>());
    expect(text).not.toContain('.example');
    expect(text).toContain('X-TV-TWITCH-AD-UNMUTE-URL="https://twitch.tv"');
    expect(text).toContain('X-TV-TWITCH-AD-TRACKING-START="https://twitch.tv"');
    expect(text).toContain('X-TV-TWITCH-AD-CREATIVE-VIEW="https://twitch.tv"');
    expect(text).toContain('X-TV-TWITCH-AD-POD-LENGTH="1",');
    expect(text).toContain('X-TV-TWITCH-AD-ADVERIFICATIONS=""');
  });
});
