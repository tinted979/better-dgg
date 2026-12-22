import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeHls } from "../../test/fake-hls";
import { createFakeVideo, FakeResizeObserver } from "../../test/fake-video";
import { type EngineOptions, KickEngine } from "./engine";

vi.mock("hls.js", async () => ({
	default: (await import("../../test/fake-hls")).FakeHls,
}));

const RECORDING = "https://rec.example/master.m3u8";
const HEIGHTS = [1080, 720, 480];
/** Seconds of finished segments in the live playlist. */
const LIVE_WINDOW_S = 40;

let engine: KickEngine;
let video: HTMLVideoElement;
let state: ReturnType<typeof createFakeVideo>["state"];

function segment(date: number, duration: number): string {
	return `#EXT-X-PROGRAM-DATE-TIME:${new Date(date).toISOString()}\n#EXTINF:${duration},\nhttps://cdn.example/${date}.ts`;
}

/** Ten finished 4s segments up to now, then one still being produced. */
function livePlaylist(): string {
	const now = Date.now();
	const segments = Array.from({ length: LIVE_WINDOW_S / 4 }, (_, i) =>
		segment(now - LIVE_WINDOW_S * 1000 + i * 4000, 4),
	);
	return [
		"#EXTM3U",
		`#EXT-X-DATERANGE:ID="t",X-SERVER-TIME="${(now / 1000).toFixed(3)}"`,
		...segments,
		"#EXT-X-PREFETCH:https://cdn.example/next.ts",
	].join("\n");
}

/** An hour of recording, ending `lag` seconds ago. */
function recordingPlaylist(lag = 30): string {
	const start = Date.now() - (3570 + lag) * 1000;
	const segments = Array.from({ length: 357 }, (_, i) =>
		segment(start + i * 10_000, 10),
	);
	return ["#EXTM3U", ...segments, "#EXT-X-ENDLIST"].join("\n");
}

function create(options: Partial<EngineOptions> = {}): void {
	engine = new KickEngine({
		video,
		liveUrl: "https://live.example/old.m3u8",
		startTime: Date.now() - 3_600_000,
		quality: "auto",
		refreshLiveUrl: async () => "https://live.example/new.m3u8",
		onChange: () => {},
		...options,
	});
	engine.start();
}

/** Starts playing the live playlist `behind` seconds behind the server, all of it buffered. */
function playLive(behind = 2): string {
	const hls = FakeHls.last;
	hls.parseManifest(HEIGHTS);
	const parsed = hls.loadPlaylist(livePlaylist());
	state.readyState = 4;
	state.currentTime = LIVE_WINDOW_S - behind;
	state.bufferedEnd = LIVE_WINDOW_S;
	hls.emit(FakeHls.Events.FRAG_BUFFERED);
	return parsed;
}

function playRecording(): void {
	const hls = FakeHls.last;
	hls.parseManifest(HEIGHTS);
	hls.loadPlaylist(recordingPlaylist());
	state.readyState = 4;
	state.currentTime = 3000;
	state.bufferedEnd = 3030;
	hls.emit(FakeHls.Events.FRAG_BUFFERED);
}

/** Lets time pass, with the video playing and media arriving in real time. */
async function run(ms: number): Promise<void> {
	for (let t = 0; t < ms; t += 250) {
		if (!state.paused) state.currentTime += 0.25 * video.playbackRate;
		state.bufferedEnd += 0.25;
		await vi.advanceTimersByTimeAsync(250);
	}
}

/** What a new hls.js instance looks like before it has downloaded anything. */
function connectionLost(): void {
	state.readyState = 0;
}

beforeEach(() => {
	vi.useFakeTimers({ now: Date.parse("2026-12-22T12:00:00Z") });
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	FakeHls.instances = [];
	({ video, state } = createFakeVideo());
});

afterEach(() => {
	engine.destroy();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("network errors", () => {
	it("keeps retrying the live feed until the connection is back", async () => {
		let online = false;
		const refreshLiveUrl = vi.fn(async () => {
			if (!online) throw new Error("request failed");
			return "https://live.example/new.m3u8";
		});
		create({ refreshLiveUrl });
		playLive();
		connectionLost();
		FakeHls.last.fail("networkError", "levelLoadError");

		await run(1000);
		expect(refreshLiveUrl).toHaveBeenCalledTimes(1);
		expect(engine.error).toBeNull();
		await run(120_000);
		expect(engine.error).toContain("Retrying");
		// Backs off: 0, 2, 4, 8, then every 15 seconds.
		expect(refreshLiveUrl.mock.calls.length).toBeLessThan(13);
		expect(FakeHls.instances).toHaveLength(1);

		online = true;
		await run(15_000);
		expect(FakeHls.last.url).toBe("https://live.example/new.m3u8");
		expect(engine.error).toContain("Retrying");
		playLive();
		expect(engine.error).toBeNull();
	});

	it("only counts media, not playlists, as recovered", async () => {
		const refreshLiveUrl = vi.fn(async () => "https://live.example/new.m3u8");
		create({ refreshLiveUrl });
		// Playlists load, but every segment is refused.
		for (let i = 0; i < 5; i++) {
			FakeHls.last.parseManifest(HEIGHTS);
			FakeHls.last.loadPlaylist(livePlaylist());
			FakeHls.last.fail("networkError", "fragLoadError", 403);
			await vi.advanceTimersByTimeAsync(1000);
		}
		expect(refreshLiveUrl.mock.calls.length).toBeLessThan(4);
	});

	it("reloads a recording whose manifest failed, at the same position", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		const date = Date.now() - 600_000;
		engine.seekToDate(date);
		const failed = FakeHls.last;
		expect(failed.url).toBe(RECORDING);
		connectionLost();
		failed.fail("networkError", "manifestLoadError");
		await run(1000);

		expect(FakeHls.last).not.toBe(failed);
		expect(FakeHls.last.url).toBe(RECORDING);
		expect(FakeHls.last.loadPlaylist(recordingPlaylist())).toContain(
			// 10 minutes before the seek; the playlist has since moved on by a second.
			"#EXT-X-START:TIME-OFFSET=2999.000",
		);
	});

	it("resumes a recording that had already loaded", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		const hls = FakeHls.last;
		hls.fail("networkError", "fragLoadError");
		await run(1000);
		expect(FakeHls.last).toBe(hls);
		expect(hls.startLoad).toHaveBeenCalledTimes(1);
	});

	it("goes back to live when the recording is gone", () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		FakeHls.last.fail("networkError", "manifestLoadError", 404);
		expect(engine.mode).toBe("live");
		expect(engine.hasRecording).toBe(false);
	});

	it("reports a stream that can't be played, and clears that when restarted", async () => {
		create({ refreshLiveUrl: async () => null });
		playLive();
		FakeHls.last.fail("networkError", "levelLoadError");
		await run(1000);
		expect(engine.error).toBe("Playback failed");

		engine.goLive();
		expect(FakeHls.instances).toHaveLength(2);
		expect(engine.error).toBeNull();
	});
});

describe("media errors", () => {
	it("recovers from any number of them spread over a long stream", async () => {
		create();
		playLive();
		for (let i = 0; i < 5; i++) {
			FakeHls.last.fail("mediaError", "bufferAppendError");
			await run(61_000);
		}
		expect(FakeHls.last.recoverMediaError).toHaveBeenCalledTimes(5);
		expect(engine.error).toBeNull();
	});

	it("gives up when recovering doesn't help", () => {
		create();
		playLive();
		for (let i = 0; i < 3; i++)
			FakeHls.last.fail("mediaError", "bufferAppendError");
		expect(engine.error).toBe("Playback failed");
	});

	it("keeps playing after recovering, unless the viewer had paused", () => {
		create();
		playLive();
		// Re-attaching pauses the video without a pause event.
		FakeHls.last.recoverMediaError.mockImplementation(() => {
			state.paused = true;
		});
		FakeHls.last.fail("mediaError", "bufferAppendError");
		expect(video.paused).toBe(false);

		video.pause();
		FakeHls.last.fail("mediaError", "bufferAppendError");
		expect(video.paused).toBe(true);
	});
});

describe("following live", () => {
	it("catches up when playback falls behind on its own", async () => {
		create();
		playLive(20);
		await run(1000);
		expect(engine.behindLive()).toBeLessThan(1);
	});

	it("stays at a position just behind live that the viewer asked for", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		// Newer than the recording's end, so it has to come from the live feed.
		engine.seekToDate(Date.now() - 20_000);
		expect(engine.mode).toBe("live");
		expect(playLive(20)).toContain("#EXT-X-START:TIME-OFFSET=20.000");
		await run(10_000);
		expect(engine.behindLive()).toBeCloseTo(18, 0);
	});

	it("moves from the end of the recording to the live feed without skipping", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		await run(6000);
		FakeHls.last.loadPlaylist(recordingPlaylist(20));
		state.currentTime = 3568;
		await run(250);
		expect(engine.mode).toBe("live");
		expect(playLive(22)).toMatch(/#EXT-X-START:TIME-OFFSET=1[78]\./);
		await run(10_000);
		expect(engine.behindLive()).toBeCloseTo(20, 0);
	});

	it("follows live when the requested position is about to expire", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.seekToDate(Date.now() - 29_500);
		expect(playLive(20)).toContain("#EXT-X-START:TIME-OFFSET=38.000");
		await run(1000);
		expect(engine.behindLive()).toBeLessThan(1);
	});

	it("doesn't skip ahead after playing in slow motion", async () => {
		create();
		playLive();
		engine.setRate(0.5);
		await run(20_000);
		engine.setRate(1);
		await run(5000);
		expect(engine.behindLive()).toBeCloseTo(10, 0);
	});

	it("survives the pause and resume of a double click", async () => {
		create();
		playLive();
		await run(2000);
		video.pause();
		await run(250);
		engine.play();
		// Fall behind: only a player still following live makes up for it.
		state.currentTime -= 15;
		await run(1000);
		expect(engine.behindLive()).toBeLessThan(1);
	});

	it("stops after a real pause", async () => {
		create();
		playLive();
		await run(2000);
		video.pause();
		await run(15_000);
		engine.play();
		await run(5000);
		expect(engine.behindLive()).toBeCloseTo(15, 0);
	});

	it("doesn't resume following when the viewer seeks during a brief pause", async () => {
		create();
		playLive();
		await run(2000);
		video.pause();
		engine.seekBy(-15);
		engine.play();
		await run(5000);
		expect(engine.behindLive()).toBeCloseTo(15, 0);
	});
});

describe("latency", () => {
	it("is right for a stream loaded after the computer slept", () => {
		create();
		// The system clock moves on during sleep; performance.now() may not.
		vi.setSystemTime(Date.now() + 3_600_000);
		playLive(2);
		expect(engine.latency()).toBeCloseTo(2, 1);
	});
});

describe("speed", () => {
	it("starts a new stream at normal speed", () => {
		create();
		engine.setRate(1.5);
		engine.destroy();
		create();
		expect(engine.rate).toBe(1);
		// Attaching a source makes the browser apply the default speed.
		expect(video.defaultPlaybackRate).toBe(1);
	});
});

describe("auto quality on the live feed", () => {
	const loading = () => FakeHls.last.levels[FakeHls.last.loadLevel]?.height;

	async function resize(height: number): Promise<void> {
		state.clientHeight = height;
		FakeResizeObserver.resizeAll();
		await run(1500);
	}

	async function stall(times: number): Promise<void> {
		for (let i = 0; i < times; i++) {
			video.dispatchEvent(new Event("waiting"));
			await run(1000);
		}
	}

	it("goes up when the player grows, but not down when it shrinks", async () => {
		create();
		playLive();
		expect(loading()).toBe(720);
		await resize(1440);
		expect(loading()).toBe(1080);
		await resize(400);
		expect(loading()).toBe(1080);
	});

	it("leaves a chosen quality alone", async () => {
		create({ quality: "480p60" });
		playLive();
		await resize(1440);
		expect(loading()).toBe(480);
	});

	it("comes back up after stalls, waiting longer each time", async () => {
		state.clientHeight = 1080;
		create();
		playLive();
		await run(6000);
		// Four stalls grow the safety buffer first; two more step the quality down.
		await stall(6);
		expect(loading()).toBe(720);
		await run(110_000);
		expect(loading()).toBe(720);
		await run(15_000);
		expect(loading()).toBe(1080);

		await stall(6);
		expect(loading()).toBe(720);
		await run(200_000);
		expect(loading()).toBe(720);
		await run(60_000);
		expect(loading()).toBe(1080);
	});
});
