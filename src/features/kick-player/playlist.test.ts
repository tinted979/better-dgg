import { describe, expect, it } from "vitest";
import {
	expandPrefetch,
	firstVariant,
	isEnded,
	parseSegments,
	pickLevelForHeight,
	pickQuality,
	qualityLabel,
	rewritePlaylist,
	serverTimeOf,
	slugFromKickSrc,
	timeForDate,
} from "./playlist";

// Shaped like an IVS live media playlist: finished segments, then segments still being produced.
const LIVE = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:5337
#EXT-X-DATERANGE:ID="playlist-creation-1797724935",CLASS="timestamp",START-DATE="2026-12-20T00:02:15.588Z",END-ON-NEXT=YES,X-SERVER-TIME="1797724935.59"
#EXT-X-PROGRAM-DATE-TIME:2026-12-20T00:02:04.482Z
#EXTINF:4.166,live
https://cdn.example/a.ts
#EXT-X-PROGRAM-DATE-TIME:2026-12-20T00:02:08.648Z
#EXTINF:4.167,live
https://cdn.example/b.ts
#EXT-X-PREFETCH:https://cdn.example/c.ts
#EXT-X-PREFETCH:https://cdn.example/d.ts
`;
const LIVE_T0 = Date.parse("2026-12-20T00:02:04.482Z");

// Shaped like Kick's recording playlists (stream.kick.com …/1080p60/playlist.m3u8).
const RECORDING = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:15
#EXT-X-PLAYLIST-TYPE:EVENT
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PROGRAM-DATE-TIME:2026-12-19T17:51:40.000Z
#EXTINF:12.5,
0.ts
#EXT-X-PROGRAM-DATE-TIME:2026-12-19T17:51:52.500Z
#EXTINF:14,
1.ts
#EXTINF:10,
2.ts
#EXT-X-ENDLIST
`;

const T0 = Date.parse("2026-12-19T17:51:40.000Z");

describe("slugFromKickSrc", () => {
	it("reads the channel from Kick embed URLs", () => {
		expect(
			slugFromKickSrc("https://player.kick.com/destiny?autoplay=true"),
		).toBe("destiny");
		expect(slugFromKickSrc("https://player.kick.com/some%20one")).toBe(
			"some one",
		);
	});

	it("rejects other URLs", () => {
		expect(slugFromKickSrc("https://player.twitch.tv/?channel=x")).toBeNull();
		expect(slugFromKickSrc("https://player.kick.com/")).toBeNull();
		expect(slugFromKickSrc("not a url")).toBeNull();
	});
});

describe("parseSegments", () => {
	it("times segments from 0 and carries dates forward", () => {
		expect(parseSegments(RECORDING)).toEqual([
			{ start: 0, duration: 12.5, date: T0 },
			{ start: 12.5, duration: 14, date: T0 + 12_500 },
			{ start: 26.5, duration: 10, date: T0 + 26_500 },
		]);
	});

	it("ignores tags that aren't segments, like IVS prefetch hints", () => {
		const live = `#EXTM3U
#EXT-X-PROGRAM-DATE-TIME:2026-12-19T17:51:40.000Z
#EXTINF:2.000,live
https://example.com/a.ts
#EXT-X-PREFETCH:https://example.com/b.ts
`;
		expect(parseSegments(live)).toEqual([{ start: 0, duration: 2, date: T0 }]);
	});
});

describe("timeForDate", () => {
	const segments = parseSegments(RECORDING);

	it("maps a date inside a segment", () => {
		expect(timeForDate(segments, T0 + 13_500)).toBeCloseTo(13.5);
	});

	it("handles dates before the first segment", () => {
		expect(timeForDate(segments, T0 - 5000)).toBeNull();
		expect(timeForDate(segments, T0 - 5000, true)).toBe(0);
	});

	it("returns null past the end or without dates", () => {
		expect(timeForDate(segments, T0 + 36_500)).toBeNull();
		expect(
			timeForDate([{ start: 0, duration: 2, date: null }], T0, true),
		).toBeNull();
	});
});

describe("rewritePlaylist", () => {
	it("strips ENDLIST only when asked", () => {
		expect(rewritePlaylist(RECORDING, { stripEndlist: true })).not.toContain(
			"#EXT-X-ENDLIST",
		);
		expect(rewritePlaylist(RECORDING, { stripEndlist: false })).toContain(
			"#EXT-X-ENDLIST",
		);
	});

	it("adds a start offset for the requested date", () => {
		const out = rewritePlaylist(RECORDING, {
			stripEndlist: false,
			startDate: T0 + 20_000,
		});
		expect(out.split("\n").slice(0, 2)).toEqual([
			"#EXTM3U",
			"#EXT-X-START:TIME-OFFSET=20.000",
		]);
	});

	it("starts just before the end at the latest, if asked to", () => {
		const start = (startDate: number, clampEnd?: boolean) =>
			rewritePlaylist(RECORDING, { stripEndlist: false, startDate, clampEnd });
		expect(start(T0 + 60_000)).not.toContain("EXT-X-START");
		expect(start(T0 + 60_000, true)).toContain("TIME-OFFSET=34.500\n");
		expect(start(Infinity, true)).toContain("TIME-OFFSET=34.500\n");
		expect(start(T0 + 36_400, true)).toContain("TIME-OFFSET=34.500\n");
		expect(start(T0 + 20_000, true)).toContain("TIME-OFFSET=20.000\n");
	});

	it("leaves multivariant playlists alone", () => {
		const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080
1080p60/playlist.m3u8
#EXT-X-ENDLIST
`;
		expect(rewritePlaylist(master, { stripEndlist: true, startDate: T0 })).toBe(
			master,
		);
	});
});

describe("low-latency live playlists", () => {
	it("reads the server time stamp", () => {
		expect(serverTimeOf(LIVE)).toBe(1797724935590);
		expect(serverTimeOf(RECORDING)).toBeNull();
	});

	it("turns prefetch hints into segments timed like the last finished one", () => {
		const segments = parseSegments(expandPrefetch(LIVE));
		expect(segments.map((s) => s.duration)).toEqual([
			4.166, 4.167, 4.167, 4.167,
		]);
		// Dates carry forward, so the in-progress segment starts where the last one ended.
		expect(segments[2]?.date).toBe(LIVE_T0 + 8_333);
		expect(expandPrefetch(LIVE)).not.toContain("#EXT-X-PREFETCH");
	});

	it("starts inside a segment that's still being produced", () => {
		// 1.5s behind the server stamp falls in the first prefetched segment.
		const out = rewritePlaylist(LIVE, {
			stripEndlist: false,
			expandPrefetch: true,
			startDate: 1797724935590 - 1500,
		});
		const offset = Number(out.match(/TIME-OFFSET=([\d.]+)/)?.[1]);
		expect(offset).toBeGreaterThan(8.333);
		expect(offset).toBeLessThan(12.5);
		expect(LIVE_T0 + offset * 1000).toBeCloseTo(1797724935590 - 1500, -1);
	});

	it("leaves prefetch hints alone unless asked", () => {
		expect(rewritePlaylist(LIVE, { stripEndlist: false })).toContain(
			"#EXT-X-PREFETCH",
		);
	});
});

describe("qualities", () => {
	it("picks the smallest quality about as tall as the player, else the tallest", () => {
		const heights = [1080, 720, 480, 360, 160];
		expect(pickLevelForHeight(heights, 839)).toBe(0);
		expect(pickLevelForHeight(heights, 700)).toBe(1);
		expect(pickLevelForHeight(heights, 400)).toBe(3);
		expect(pickLevelForHeight(heights, 2160)).toBe(0);
		expect(pickLevelForHeight(heights, Infinity)).toBe(0);
		expect(pickLevelForHeight([], 720)).toBe(-1);
	});

	it("labels by height, adding the frame rate above 30fps", () => {
		expect(qualityLabel(1080, 60)).toBe("1080p60");
		expect(qualityLabel(480, 30)).toBe("480p");
		expect(qualityLabel(720, 0)).toBe("720p");
	});

	it("picks the saved quality, else the best one no taller, else the smallest", () => {
		const labels = ["160p", "360p", "480p", "720p60", "1080p60"];
		expect(pickQuality(labels, "720p60")).toBe(3);
		expect(pickQuality(labels, "720p")).toBe(3);
		expect(pickQuality(labels, "900p")).toBe(3);
		expect(pickQuality(labels, "144p")).toBe(0);
		expect(pickQuality([], "720p")).toBe(-1);
	});
});

describe("checking a feed", () => {
	it("finds the first media playlist it lists", () => {
		const variant = (url: string) => `#EXT-X-STREAM-INF:BANDWIDTH=1\r\n${url}`;
		expect(
			firstVariant(
				`#EXTM3U\r\n\r\n${variant("720/a.m3u8")}\r\n${variant("480/b.m3u8")}`,
			),
		).toBe("720/a.m3u8");
		expect(firstVariant("#EXTM3U\n")).toBeNull();
	});

	it("tells whether it has ended", () => {
		expect(isEnded("#EXTM3U\r\n#EXT-X-ENDLIST\r\n")).toBe(true);
		expect(isEnded("#EXTM3U\n#EXTINF:4,\na.ts")).toBe(false);
	});
});
