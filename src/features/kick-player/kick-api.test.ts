import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGmStub, setXhrHandler } from "../../test/gm-stub";
import {
	fetchChannel,
	fetchRecordingUrl,
	findLiveVodId,
	parseChannel,
	parseKickTime,
} from "./kick-api";

beforeEach(() => resetGmStub());
afterEach(() => vi.unstubAllGlobals());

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

	it("prefers the entry matching the livestream id", () => {
		expect(findLiveVodId(videos, 1)).toBe("old-uuid");
	});

	it("falls back to the live entry", () => {
		expect(findLiveVodId(videos, 99)).toBe("live-uuid");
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

	it("resolves the recording through DGG's VOD endpoint", async () => {
		setXhrHandler(() => ({
			status: 200,
			body: [{ id: 5, is_live: true, video: { uuid: "abc" } }],
		}));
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
