import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGmStub, setXhrHandler } from "../../test/gm-stub";
import {
	fetchChannel,
	fetchLiveChannel,
	fetchRecordingUrl,
	findLiveVodId,
	parseChannel,
	parseKickTime,
} from "./kick-api";

beforeEach(() => resetGmStub());
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("parseChannel", () => {
	it("reads the live stream", () => {
		expect(
			parseChannel({
				playback_url: "https://x.live-video.net/a.m3u8?token=t",
				livestream: {
					id: 144647896,
					is_live: true,
					start_time: "2026-12-19 17:51:44",
				},
			}),
		).toEqual({
			playbackUrl: "https://x.live-video.net/a.m3u8?token=t",
			isLive: true,
			livestreamId: 144647896,
			startTime: Date.parse("2026-12-19T17:51:44Z"),
		});
	});

	it("treats a missing livestream as offline", () => {
		expect(parseChannel({ playback_url: null, livestream: null })).toEqual({
			playbackUrl: null,
			isLive: false,
			livestreamId: null,
			startTime: null,
		});
	});

	it("reads Kick timestamps as UTC", () => {
		expect(parseKickTime("2026-12-19 17:51:44")).toBe(
			Date.UTC(2026, 11, 19, 17, 51, 44),
		);
		expect(parseKickTime("nonsense")).toBeNull();
	});
});

describe("findLiveVodId", () => {
	const videos = [
		{ id: 2, is_live: true, video: { uuid: "live-uuid" } },
		{ id: 1, is_live: false, video: { uuid: "old-uuid" } },
	];

	it("finds the entry matching the livestream id", () => {
		expect(findLiveVodId(videos, 1)).toBe("old-uuid");
		expect(findLiveVodId(videos, 2)).toBe("live-uuid");
	});

	it("doesn't take the stream before for one that isn't listed yet", () => {
		expect(findLiveVodId(videos, 99)).toBeNull();
	});

	it("takes the live entry if the livestream's id is unknown", () => {
		expect(findLiveVodId(videos, null)).toBe("live-uuid");
	});

	it("handles unexpected responses", () => {
		expect(findLiveVodId([{ id: 1, is_live: false }], null)).toBeNull();
		expect(findLiveVodId({} as never, null)).toBeNull();
	});
});

describe("requests", () => {
	it("fetches the channel through GM_xmlhttpRequest", async () => {
		setXhrHandler((url) =>
			url === "https://kick.com/api/v2/channels/destiny"
				? { status: 200, body: { livestream: { id: 5, is_live: true } } }
				: null,
		);
		await expect(fetchChannel("destiny")).resolves.toMatchObject({
			isLive: true,
			livestreamId: 5,
		});
	});

	it("rejects on HTTP errors", async () => {
		setXhrHandler(() => ({ status: 403, body: {} }));
		await expect(fetchChannel("destiny")).rejects.toThrow("403");
	});

	it.each([
		["offline", { livestream: null, playback_url: "https://x/a.m3u8" }],
		["live without a playlist", { livestream: { id: 5, is_live: true } }],
	])("has no live channel when it's %s", async (_name, body) => {
		setXhrHandler(() => ({ status: 200, body }));
		await expect(fetchLiveChannel("destiny")).resolves.toBeNull();
	});

	it("asks for the videos at an address that browsers can't have stored", async () => {
		const urls: string[] = [];
		setXhrHandler((url) => {
			urls.push(url);
			return { status: 200, body: [] };
		});
		vi.useFakeTimers();
		await fetchRecordingUrl("destiny", 5);
		vi.advanceTimersByTime(60_000);
		await fetchRecordingUrl("destiny", 5);
		expect(new Set(urls).size).toBe(2);
	});

	it("resolves the recording through DGG's VOD endpoint", async () => {
		setXhrHandler((url) =>
			new URL(url).pathname === "/api/v2/channels/destiny/videos"
				? {
						status: 200,
						body: [{ id: 5, is_live: true, video: { uuid: "abc" } }],
					}
				: null,
		);
		const fetchMock = vi.fn(async () =>
			Response.json({
				data: { source: "https://stream.kick.com/master.m3u8" },
			}),
		);
		vi.stubGlobal("fetch", fetchMock);

		await expect(fetchRecordingUrl("destiny", 5)).resolves.toBe(
			"https://stream.kick.com/master.m3u8",
		);
		expect(fetchMock).toHaveBeenCalledWith(
			"/api/kick/vod/destiny/abc",
			expect.anything(),
		);
	});
});
