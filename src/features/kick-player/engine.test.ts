import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeHls } from "../../test/fake-hls";
import { createFakeVideo, FakeResizeObserver } from "../../test/fake-video";
import { resetGmStub, setXhrHandler } from "../../test/gm-stub";
import { type EngineOptions, KickEngine } from "./engine";

vi.mock("hls.js", async () => ({
	default: (await import("../../test/fake-hls")).FakeHls,
}));

const RECORDING = "https://rec.example/master.m3u8";
const HEIGHTS = [1080, 720, 480];
/** Seconds of finished segments in the live playlist, about as many as Kick lists. */
const LIVE_WINDOW_S = 32;
const NOW = Date.parse("2026-12-22T12:00:00Z");
const STREAM_START = NOW - 3_600_000;

let engine: KickEngine;
let video: HTMLVideoElement;
let state: ReturnType<typeof createFakeVideo>["state"];

function segment(date: number, duration: number): string {
	return `#EXT-X-PROGRAM-DATE-TIME:${new Date(date).toISOString()}\n#EXTINF:${duration},\nhttps://cdn.example/${date}.ts`;
}

/** Finished 4s segments up to now, then one still being produced. Their dates are `late` seconds old. */
function livePlaylist({ serverTime = true, late = 0 } = {}): string {
	const now = Date.now();
	const segments = Array.from({ length: LIVE_WINDOW_S / 4 }, (_, i) =>
		segment(now - (LIVE_WINDOW_S + late) * 1000 + i * 4000, 4),
	);
	return [
		"#EXTM3U",
		...(serverTime
			? [`#EXT-X-DATERANGE:ID="t",X-SERVER-TIME="${(now / 1000).toFixed(3)}"`]
			: []),
		...segments,
		"#EXT-X-PREFETCH:https://cdn.example/next.ts",
	].join("\n");
}

/** The recording of a stream that started an hour before the test, ending about `lag` seconds ago. */
function recordingPlaylist(lag = 30): string {
	const length = Math.floor((Date.now() - lag * 1000 - STREAM_START) / 2000);
	const segments = Array.from({ length }, (_, i) =>
		segment(STREAM_START + i * 2000, 2),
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
function playLive(behind = 2, playlist = livePlaylist()): string {
	const hls = FakeHls.last;
	hls.parseManifest(HEIGHTS);
	const parsed = hls.loadPlaylist(playlist);
	state.readyState = 4;
	state.currentTime = LIVE_WINDOW_S - behind;
	state.bufferedEnd = LIVE_WINDOW_S;
	hls.emit(FakeHls.Events.FRAG_BUFFERED);
	return parsed;
}

/** Starts playing the recording 10 minutes ago, or `behind` seconds behind the server. */
function playRecording(behind = 600, lag = 30): string {
	const hls = FakeHls.last;
	hls.parseManifest(HEIGHTS);
	const parsed = hls.loadPlaylist(recordingPlaylist(lag));
	state.readyState = 4;
	state.currentTime = (Date.now() - STREAM_START) / 1000 - behind;
	state.bufferedEnd = state.currentTime + 30;
	hls.emit(FakeHls.Events.FRAG_BUFFERED);
	return parsed;
}

/** Seconds between the server and the start position in a playlist given to hls.js. */
function startsBehind(playlist: string): number | null {
	const offset = playlist.match(/#EXT-X-START:TIME-OFFSET=([\d.]+)/)?.[1];
	const first = playlist.match(/#EXT-X-PROGRAM-DATE-TIME:(.+)/)?.[1];
	if (!offset || !first) return null;
	return (Date.now() - Date.parse(first)) / 1000 - Number(offset);
}

/** `run()` on the live feed, with hls.js refreshing the playlist. */
async function runLive(ms: number, late = 0): Promise<void> {
	const hls = FakeHls.last;
	for (let t = 0; t < ms && hls === FakeHls.last; t += 2000) {
		await run(2000);
		if (hls === FakeHls.last) hls.loadPlaylist(livePlaylist({ late }));
	}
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
	vi.useFakeTimers({ now: NOW });
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	resetGmStub();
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
			"#EXT-X-START:TIME-OFFSET=3000.000",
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

	it("is back at live after a short outage", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		await run(3000);
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(3000);
		expect(FakeHls.instances).toHaveLength(2);
		expect(startsBehind(playLive())).toBeCloseTo(2, 0);
	});

	it("keeps a skip made while waiting for a new live playlist", async () => {
		let answer = (_url: string) => {};
		create({
			refreshLiveUrl: () => new Promise((resolve) => (answer = resolve)),
		});
		playLive();
		await run(2000);
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(0);
		engine.seekBy(-10);
		answer("https://live.example/new.m3u8");
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeHls.instances).toHaveLength(2);
		expect(startsBehind(playLive(12))).toBeCloseTo(12, 0);
	});

	it("doesn't take a live playlist that hung for an expired one", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.seekToDate(Date.now() - 20_000);
		expect(engine.mode).toBe("live");
		await vi.advanceTimersByTimeAsync(15_000);
		FakeHls.last.fail("networkError", "manifestLoadError");
		await vi.advanceTimersByTimeAsync(0);
		expect(engine.mode).toBe("dvr");
		expect(startsBehind(playRecording(35, 10))).toBeCloseTo(35, 0);
	});

	it("goes back to live after Kick briefly had no live playlist", async () => {
		create({ refreshLiveUrl: async () => null });
		playLive();
		engine.setRecording(RECORDING);
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(0);
		expect(engine.mode).toBe("dvr");
		playRecording(32, 30);
		await run(2000);

		engine.setLive(true);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive())).toBeCloseTo(2, 0);
		// Or by itself, on reaching the recording's end.
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(0);
		playRecording(14, 12);
		await run(6000);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive())).toBeCloseTo(2, 0);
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

	it.each([false, true])(
		"plays again after that as long as the stream is live (paused: %s)",
		async (paused) => {
			create({ refreshLiveUrl: async () => null });
			playLive();
			await run(2000);
			if (paused) video.pause();
			await run(250);
			FakeHls.last.fail("networkError", "levelLoadError");
			await run(1000);
			expect(engine.error).toBe("Playback failed");

			await vi.advanceTimersByTimeAsync(20_000);
			engine.setLive(true);
			expect(FakeHls.instances).toHaveLength(2);
			expect(engine.error).toBeNull();
			// At live, or for a viewer who had paused where they were.
			expect(startsBehind(playLive())).toBeCloseTo(paused ? 23 : 2, 0);
			expect(video.paused).toBe(paused);
			engine.setLive(true);
			expect(FakeHls.instances).toHaveLength(2);
		},
	);

	it("doesn't start the recording for a viewer who had paused before that", async () => {
		create({ refreshLiveUrl: async () => null });
		playLive();
		await run(2000);
		video.pause();
		await run(250);
		FakeHls.last.fail("networkError", "levelLoadError");
		await run(1000);
		expect(engine.error).toBe("Playback failed");
		engine.setRecording(RECORDING);
		engine.setLive(false);
		expect(engine.mode).toBe("dvr");
		expect(video.paused).toBe(true);
	});

	it("plays live after that when there turned out to be no recording", async () => {
		create();
		engine.setRecording(RECORDING);
		engine.setLive(false);
		await run(1500);
		video.pause();
		FakeHls.last.fail("networkError", "manifestLoadError", 404);
		expect(engine.error).toBe("Playback failed");
		engine.setLive(true);
		expect(engine.mode).toBe("live");
		expect(FakeHls.instances).toHaveLength(3);
		expect(video.paused).toBe(true);
	});

	it.each(["pause", "play"] as const)(
		"remembers a %s right before that",
		async (action) => {
			create({ refreshLiveUrl: async () => null });
			playLive();
			await run(2000);
			if (action === "play") {
				video.pause();
				await run(2000);
			}
			FakeHls.last.fail("networkError", "levelLoadError");
			if (action === "play") engine.play();
			else video.pause();
			await vi.advanceTimersByTimeAsync(0);
			expect(engine.error).toBe("Playback failed");
			engine.setLive(true);
			expect(video.paused).toBe(action === "pause");
		},
	);
});

it("asks for segments of the live feed again when the connection was lost", () => {
	create();
	expect(FakeHls.last.retriesSegment(0)).toBe(true);
	expect(FakeHls.last.retriesSegment(404)).toBe(false);
	// Every couple of seconds, for about half a minute.
	expect(FakeHls.last.maxSegmentRetryDelay).toBeLessThanOrEqual(2000);
	expect(FakeHls.last.retriesSegment(0, 12)).toBe(true);
	expect(FakeHls.last.retriesSegment(0, 20)).toBe(false);
});

describe("segments of the recording that fail", () => {
	/** Seconds behind the server of the position asked for. */
	const BEHIND = 600;

	beforeEach(() => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - BEHIND * 1000);
	});

	/** The playlist has loaded, but no segment. */
	function loadPlaylistOnly(): string {
		FakeHls.last.parseManifest(HEIGHTS);
		return FakeHls.last.loadPlaylist(recordingPlaylist());
	}

	it("are requested again when the connection is lost for a moment", () => {
		playRecording();
		const hls = FakeHls.last;
		expect(hls.retriesSegment(0)).toBe(true);
		expect(hls.retriesSegment(0, 5)).toBe(true);
		expect(hls.retriesSegment(0, 6)).toBe(false);
		// As hls.js does by itself.
		expect(hls.retriesSegment(503)).toBe(true);
		expect(hls.retriesSegment(404)).toBe(false);
	});

	it.each([0, 503])(
		"aren't skipped when the connection stays away (status %i)",
		async (code) => {
			playRecording();
			await run(5000);
			const hls = FakeHls.last;
			const position = Date.now() - BEHIND * 1000;
			hls.skipSegment(code);
			hls.skipSegment(code);
			// Or it would go on skipping.
			expect(hls.stopLoad).toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(0);

			expect(FakeHls.last).not.toBe(hls);
			expect(FakeHls.last.url).toBe(RECORDING);
			expect(video.paused).toBe(false);
			expect(startsBehind(playRecording())).toBeCloseTo(
				(Date.now() - position) / 1000,
				0,
			);
		},
	);

	it("are loaded again after one was skipped and then the playlist failed", async () => {
		playRecording();
		const hls = FakeHls.last;
		hls.skipSegment();
		hls.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(0);
		expect(hls.startLoad).not.toHaveBeenCalled();
		expect(startsBehind(playRecording())).toBeCloseTo(BEHIND, 0);
	});

	it("are left out when only single ones are broken", async () => {
		playRecording();
		const hls = FakeHls.last;
		for (let i = 0; i < 3; i++) {
			hls.skipSegment();
			hls.emit(FakeHls.Events.FRAG_BUFFERED);
			await run(1000);
		}
		// These don't exist, so trying again wouldn't help.
		for (let i = 0; i < 3; i++) hls.skipSegment(404);
		await run(1000);
		expect(FakeHls.last).toBe(hls);
		expect(hls.stopLoad).not.toHaveBeenCalled();
	});

	it("don't change where playback starts", () => {
		expect(startsBehind(loadPlaylistOnly())).toBeCloseTo(BEHIND, 0);
		// hls.js reads the start again from the playlist of another quality, or a newer one.
		const again = FakeHls.last.loadPlaylist(recordingPlaylist());
		expect(startsBehind(again)).toBeCloseTo(BEHIND, 0);

		FakeHls.last.emit(FakeHls.Events.FRAG_BUFFERED);
		const playing = FakeHls.last.loadPlaylist(recordingPlaylist());
		expect(startsBehind(playing)).toBeNull();
	});

	it("don't bring back an earlier position asked for", () => {
		loadPlaylistOnly();
		engine.seekToDate(Date.now() - 1_200_000);
		const playlist = FakeHls.last.loadPlaylist(recordingPlaylist());
		expect(startsBehind(playlist)).toBeCloseTo(1200, 0);
	});

	it("don't lose the position when nothing has loaded yet", async () => {
		loadPlaylistOnly();
		const failed = FakeHls.last;
		failed.fail("networkError", "fragLoadError", 503);
		await vi.advanceTimersByTimeAsync(0);
		expect(failed.startLoad).not.toHaveBeenCalled();
		expect(FakeHls.last).not.toBe(failed);
		expect(startsBehind(playRecording())).toBeCloseTo(BEHIND, 0);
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

	it("plays on from there when the viewer presses Play after that", () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		const fail = () => FakeHls.last.fail("mediaError", "bufferAppendError");
		for (let i = 0; i < 3; i++) fail();
		expect(engine.error).toBe("Playback failed");

		engine.play();
		expect(engine.error).toBeNull();
		expect(engine.mode).toBe("dvr");
		expect(startsBehind(playRecording())).toBeCloseTo(600, 0);
		expect(video.paused).toBe(false);
		// Starts counting afresh.
		fail();
		expect(engine.error).toBeNull();
	});

	it("keeps playing after recovering, unless the viewer had paused", () => {
		create();
		playLive();
		FakeHls.last.fail("mediaError", "bufferAppendError");
		expect(video.paused).toBe(false);

		video.pause();
		FakeHls.last.fail("mediaError", "bufferAppendError");
		expect(video.paused).toBe(true);
	});

	it.each([false, true])(
		"keeps an old position when hls.js recovers by itself (paused: %s)",
		async (paused) => {
			create();
			playLive();
			engine.setRecording(RECORDING);
			await runLive(20_000);
			engine.seekBy(-34);
			if (paused) video.pause();
			await run(250);
			FakeHls.last.resetMedia();
			expect(engine.mode).toBe("dvr");
			expect(video.paused).toBe(paused);
			expect(startsBehind(playRecording(36, 34))).toBeCloseTo(36, 0);
		},
	);

	it("leaves a newer position to hls.js", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		await runLive(20_000);
		engine.seekBy(-15);
		await run(250);
		FakeHls.last.resetMedia();
		expect(FakeHls.instances).toHaveLength(1);
	});

	it.each([
		["auto", 1],
		["1080p60", 0],
	])(
		"keeps the quality (%s) when hls.js recovers by itself, unless that keeps happening",
		async (quality, level) => {
			create({ quality });
			playLive();
			const hls = FakeHls.last;
			expect(hls.loadLevel).toBe(level);
			hls.resetMedia();
			expect(hls.loadLevel).toBe(level);
			await run(10_000);
			hls.resetMedia();
			expect(hls.loadLevel).toBe(-1);
			await run(61_000);
			hls.resetMedia();
			expect(hls.loadLevel).toBe(level);
			// One chosen in the meantime gets its own chance.
			engine.setQuality("480p60");
			hls.resetMedia();
			expect(hls.loadLevel).toBe(2);
		},
	);

	it("goes on catching up when hls.js recovers by itself", async () => {
		create();
		playLive();
		await run(16_000);
		state.currentTime -= 2;
		await run(250);
		expect(video.playbackRate).toBeGreaterThan(1);
		const time = state.currentTime;
		const end = state.bufferedEnd;
		FakeHls.last.resetMedia();
		expect(video.playbackRate).toBe(1);
		Object.assign(state, {
			readyState: 4,
			currentTime: time,
			bufferedEnd: end,
		});
		await run(6000);
		expect(video.playbackRate).toBeGreaterThan(1);
	});
});

describe("a live feed that ends before the stream does", () => {
	const NEW_FEED = "https://live.example/new.m3u8";
	/** What the new feed's first quality answers with. Null: the feed isn't there. */
	let feed: string | null;
	let refreshLiveUrl: ReturnType<typeof vi.fn<() => Promise<string | null>>>;

	const ended = (playlist = livePlaylist()) => `${playlist}\n#EXT-X-ENDLIST`;

	/** Plays the feed to its end. Browsers pause there. */
	function reachEnd(): void {
		state.ended = true;
		video.pause();
	}

	/** Long enough for the next look for a new feed. */
	const nextCheck = () => vi.advanceTimersByTimeAsync(10_500);

	beforeEach(async () => {
		feed = null;
		setXhrHandler((url) => {
			if (feed !== null && url === NEW_FEED)
				return {
					status: 200,
					body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\n480/index.m3u8\n",
				};
			if (feed !== null && url === "https://live.example/720/index.m3u8")
				return { status: 200, body: feed };
			return { status: 404, body: "" };
		});
		refreshLiveUrl = vi.fn(async () => NEW_FEED);
		create({ refreshLiveUrl });
		playLive();
		await run(2000);
		FakeHls.last.loadPlaylist(ended());
	});

	it("goes on in the next one once that's there", async () => {
		await run(2000);
		reachEnd();
		refreshLiveUrl.mockResolvedValueOnce(null);
		refreshLiveUrl.mockRejectedValueOnce(new Error("request failed"));
		await nextCheck();
		await nextCheck();
		await nextCheck();
		feed = ended();
		await nextCheck();
		feed = "#EXTM3U\n#EXT-X-PREFETCH:https://cdn.example/first.ts";
		await nextCheck();
		// The last frame is still on screen.
		expect(refreshLiveUrl).toHaveBeenCalledTimes(5);
		expect(FakeHls.instances).toHaveLength(1);
		expect(engine.error).toBeNull();

		feed = livePlaylist();
		await nextCheck();
		expect(FakeHls.last.url).toBe(NEW_FEED);
		expect(startsBehind(playLive())).toBeCloseTo(2, 0);
		expect(video.paused).toBe(false);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeHls.instances).toHaveLength(2);
	});

	it.each(["goLive", "play"] as const)(
		"looks for it at once on %s, without starting over",
		async (action) => {
			reachEnd();
			await vi.advanceTimersByTimeAsync(1000);
			const plays = vi.mocked(video.play).mock.calls.length;
			const time = state.currentTime;
			// As when the key is held down.
			engine[action]();
			engine[action]();
			await vi.advanceTimersByTimeAsync(0);
			expect(refreshLiveUrl).toHaveBeenCalledTimes(1);
			expect(video.play).toHaveBeenCalledTimes(plays);
			expect(state.currentTime).toBe(time);

			feed = livePlaylist();
			engine[action]();
			await vi.advanceTimersByTimeAsync(0);
			expect(FakeHls.last.url).toBe(NEW_FEED);
			expect(video.paused).toBe(false);
		},
	);

	it("plays from the start again only if another quality's playlist hasn't ended yet", async () => {
		reachEnd();
		FakeHls.last.loadPlaylist(livePlaylist());
		await vi.advanceTimersByTimeAsync(20_000);
		const plays = vi.mocked(video.play).mock.calls.length;
		engine.play();
		engine.goLive();
		expect(video.play).toHaveBeenCalledTimes(plays + 1);
		expect(refreshLiveUrl).not.toHaveBeenCalled();
	});

	it("looks for it even if the video never gets to the end", async () => {
		feed = livePlaylist();
		await nextCheck();
		expect(FakeHls.instances).toHaveLength(2);
	});

	it("starts the next one at live however long the old one delivered nothing", async () => {
		FakeHls.last.loadPlaylist(livePlaylist());
		await vi.advanceTimersByTimeAsync(20_000);
		FakeHls.last.loadPlaylist(ended());
		reachEnd();
		feed = livePlaylist();
		await nextCheck();
		expect(startsBehind(playLive())).toBeCloseTo(2, 0);
	});

	it("doesn't take a viewer who paused before it had ended there", async () => {
		engine.setRecording(RECORDING);
		FakeHls.last.loadPlaylist(livePlaylist());
		video.pause();
		FakeHls.last.loadPlaylist(ended());
		state.ended = true;
		feed = livePlaylist();
		await nextCheck();
		expect(FakeHls.instances).toHaveLength(1);
		engine.setLive(false);
		playRecording(4, 2);
		engine.setLive(true);
		expect(video.paused).toBe(true);
	});

	it("does take them there when they press Play", async () => {
		video.pause();
		state.ended = true;
		await vi.advanceTimersByTimeAsync(1000);
		feed = livePlaylist();
		engine.play();
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeHls.instances).toHaveLength(2);
		expect(video.paused).toBe(false);
	});

	it("plays the next one after a network error at the end", async () => {
		reachEnd();
		await vi.advanceTimersByTimeAsync(1000);
		FakeHls.last.fail("networkError", "fragLoadError", 404);
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeHls.instances).toHaveLength(2);
		expect(video.paused).toBe(false);
	});

	it("doesn't flood Kick with requests after the computer slept through the end", async () => {
		engine.setRecording(RECORDING);
		await run(5000);
		vi.setSystemTime(Date.now() + 60_000);
		FakeHls.last.loadPlaylist(ended());
		// Out of buffer, so playback stands still.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(engine.mode).toBe("live");
		expect(refreshLiveUrl.mock.calls.length).toBeGreaterThan(3);
		expect(refreshLiveUrl.mock.calls.length).toBeLessThan(8);
	});

	it("keeps looking when the next one ends right away", async () => {
		engine.setRecording(RECORDING);
		reachEnd();
		feed = livePlaylist();
		await nextCheck();
		feed = null;
		playLive(1, ended(`#EXTM3U\n${segment(Date.now() - 4000, 4)}`));
		state.currentTime = 4;
		reachEnd();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(engine.mode).toBe("live");
		feed = livePlaylist();
		await nextCheck();
		expect(FakeHls.instances).toHaveLength(3);
		expect(video.paused).toBe(false);
	});

	it("plays what's left for a viewer who was behind when they go live", async () => {
		engine.seekBy(-15);
		video.pause();
		const time = state.currentTime;
		engine.goLive();
		expect(state.currentTime).toBe(time);
		expect(video.paused).toBe(false);
		feed = livePlaylist();
		await nextCheck();
		expect(FakeHls.instances).toHaveLength(2);
	});

	it("doesn't take a viewer who goes back away from there", async () => {
		reachEnd();
		await vi.advanceTimersByTimeAsync(1000);
		let answer = (_url: string) => {};
		refreshLiveUrl.mockReturnValueOnce(
			new Promise((resolve) => (answer = resolve)),
		);
		engine.goLive();
		state.ended = false;
		engine.seekBy(-15);
		engine.play();
		feed = livePlaylist();
		answer(NEW_FEED);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(FakeHls.instances).toHaveLength(1);

		reachEnd();
		await nextCheck();
		expect(FakeHls.instances).toHaveLength(2);
	});

	it("doesn't load it twice, or after the player is gone", async () => {
		reachEnd();
		await vi.advanceTimersByTimeAsync(1000);
		let answer = (_url: string) => {};
		refreshLiveUrl.mockReturnValueOnce(
			new Promise((resolve) => (answer = resolve)),
		);
		feed = livePlaylist();
		engine.goLive();
		FakeHls.last.fail("networkError", "fragLoadError");
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeHls.instances).toHaveLength(2);
		playLive(2, ended());
		answer(NEW_FEED);
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeHls.instances).toHaveLength(2);

		engine.goLive();
		engine.destroy();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeHls.instances).toHaveLength(2);
		expect(refreshLiveUrl).toHaveBeenCalledTimes(3);
	});

	it("stops looking when the stream is over, until it's back", async () => {
		reachEnd();
		await nextCheck();
		engine.setLive(false);
		feed = livePlaylist();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(refreshLiveUrl).toHaveBeenCalledTimes(1);
		expect(FakeHls.instances).toHaveLength(1);

		engine.setLive(true);
		await vi.advanceTimersByTimeAsync(250);
		expect(FakeHls.instances).toHaveLength(2);
		expect(video.paused).toBe(false);
	});

	it("goes back to live from the recording if the stream wasn't over", async () => {
		engine.setRecording(RECORDING);
		reachEnd();
		engine.setLive(false);
		playRecording(4, 2);
		expect(video.paused).toBe(true);
		engine.setLive(true);
		expect(engine.mode).toBe("live");
		expect(video.paused).toBe(false);
	});

	it("shows its end, not its start, when it's loaded again", () => {
		engine.destroy();
		create();
		const playlist = ended().replace(/^#EXT-X-DATERANGE.*$/m, "");
		expect(startsBehind(playLive(2, playlist))).toBeCloseTo(2, 0);
	});
});

describe("a viewer who pauses right away", () => {
	it("isn't overruled when the recording had just replaced the live feed", async () => {
		create({ refreshLiveUrl: async () => null });
		engine.setRecording(RECORDING);
		playLive();
		await run(2000);
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(500);
		playRecording(32, 30);
		expect(engine.mode).toBe("dvr");
		video.pause();
		await vi.advanceTimersByTimeAsync(30_000);
		engine.setLive(true);
		expect(video.paused).toBe(true);
	});

	it("finds the first frame again later", async () => {
		create();
		engine.setRecording(RECORDING);
		video.pause();
		playLive();
		await runLive(60_000);
		expect(engine.mode).toBe("dvr");
		playRecording(62, 10);
		engine.play();
		await run(1000);
		expect(engine.latency()).toBeCloseTo(62, 0);
	});

	it.each([500, 1500])(
		"isn't overruled after %i ms, before anything has loaded",
		async (ms) => {
			create();
			engine.setRecording(RECORDING);
			await vi.advanceTimersByTimeAsync(ms);
			video.pause();
			playLive();
			engine.setLive(false);
			playRecording(32, 30);
			engine.setLive(true);
			expect(video.paused).toBe(true);
		},
	);

	it("isn't overruled when the live feed ends", async () => {
		create();
		await vi.advanceTimersByTimeAsync(500);
		video.pause();
		playLive(2, `${livePlaylist()}\n#EXT-X-ENDLIST`);
		setXhrHandler((url) => ({
			status: 200,
			body: url.endsWith("new.m3u8") ? "720.m3u8" : livePlaylist(),
		}));
		await vi.advanceTimersByTimeAsync(10_500);
		expect(FakeHls.instances).toHaveLength(2);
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

	/** Nothing plays or arrives for so long that live is about to drop the position. */
	async function hang(): Promise<void> {
		create();
		playLive();
		engine.setRecording(RECORDING);
		await runLive(10_000);
		await vi.advanceTimersByTimeAsync(28_000);
		FakeHls.last.loadPlaylist(livePlaylist());
		expect(engine.latency()).toBeGreaterThan(29);
	}

	it("returns to live after a connection that hung or a short sleep", async () => {
		await hang();
		await run(250);
		expect(engine.behindLive()).toBeLessThan(1);
		// The hang made it aim further back at first.
		state.bufferedEnd = LIVE_WINDOW_S + (Date.now() - NOW) / 1000;
		await runLive(20_000);
		expect(engine.mode).toBe("live");
		expect(engine.latency()).toBeLessThan(3);
	});

	it("returns to live when the quality changes right after that", async () => {
		await hang();
		engine.setQuality("480p60");
		expect(engine.mode).toBe("live");
	});

	it("doesn't start a video that the browser wouldn't play when the feed returns", () => {
		create();
		engine.setRecording(RECORDING);
		playLive();
		state.paused = true;
		engine.setLive(false);
		engine.setLive(true);
		expect(video.paused).toBe(true);
	});

	it("doesn't start a video that the browser wouldn't play", async () => {
		await hang();
		// Blocked autoplay: there was no pause.
		state.paused = true;
		await run(250);
		expect(video.paused).toBe(true);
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
		expect(startsBehind(playLive(20))).toBeCloseTo(20, 1);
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
		FakeHls.last.loadPlaylist(recordingPlaylist(14));
		// 3606 seconds into the stream by now.
		state.currentTime = 3589;
		await run(250);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive(17))).toBeCloseTo(17, 0);
		await run(10_000);
		expect(engine.behindLive()).toBeCloseTo(15, 0);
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

	it.each([
		[
			"a moment's pause",
			async () => {
				video.pause();
				await run(2000);
				engine.play();
			},
		],
		[
			"a moment of slow motion",
			async () => {
				engine.setRate(0.5);
				await run(4000);
				engine.setRate(1);
			},
		],
	])("goes on after %s", async (_, act) => {
		create();
		playLive();
		await run(2000);
		await act();
		await run(1000);
		// The gap closes without a jump.
		expect(engine.behindLive()).toBeCloseTo(2, 0);
		expect(video.playbackRate).toBeGreaterThan(1);
		// Fall behind: only a player that follows live makes up for it.
		state.currentTime -= 15;
		await run(1000);
		expect(engine.behindLive()).toBeLessThan(1);
	});

	it("leaves slow motion where it is after a double click", async () => {
		create();
		playLive();
		await run(2000);
		engine.setRate(0.5);
		engine.goLive();
		state.currentTime -= 10;
		video.pause();
		await run(250);
		engine.play();
		await run(1000);
		expect(engine.behindLive()).toBeGreaterThan(10);
	});

	it("isn't started again by a date that hls.js got wrong", async () => {
		create();
		playLive();
		await runLive(2000);
		video.pause();
		await runLive(6000);
		engine.play();
		await runLive(4000);
		// As if the frame on screen were newer than it is.
		FakeHls.last.playingDateError = 3;
		await runLive(2000);
		FakeHls.last.playingDateError = 0;
		await runLive(4000);
		expect(engine.behindLive()).toBeCloseTo(6, 0);
	});

	it("stops after a pause of a few seconds", async () => {
		create();
		playLive();
		await run(2000);
		video.pause();
		await run(5000);
		engine.play();
		await run(10_000);
		expect(engine.behindLive()).toBeCloseTo(5, 0);
	});

	it("goes to live when a video that the browser wouldn't play is started", async () => {
		create();
		engine.setRecording(RECORDING);
		playLive();
		state.paused = true;
		for (let i = 0; i < 30; i++) {
			await run(2000);
			FakeHls.last.loadPlaylist(livePlaylist());
		}
		expect(engine.mode).toBe("live");
		engine.play();
		expect(engine.behindLive()).toBeLessThan(1);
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

describe("a muted video that the browser pauses in a background tab", () => {
	function setHidden(hidden: boolean): void {
		vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
	}

	function show(): void {
		setHidden(false);
		document.dispatchEvent(new Event("visibilitychange"));
	}

	beforeEach(() => {
		create();
		engine.setRecording(RECORDING);
		playLive();
		video.muted = true;
		setHidden(true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		Reflect.deleteProperty(document, "pictureInPictureElement");
	});

	it.each([5, 20, 90])("is back at live after %i s", async (seconds) => {
		await runLive(6000);
		video.pause();
		await runLive(seconds * 1000);
		expect(engine.mode).toBe("live");
		// Browsers resume it themselves.
		await video.play();
		show();
		await run(250);
		expect(engine.behindLive()).toBeLessThan(1);
	});

	it("plays again after its source was replaced in the meantime", async () => {
		await runLive(6000);
		video.pause();
		await runLive(20_000);
		FakeHls.last.fail("networkError", "levelLoadError", 403);
		await vi.advanceTimersByTimeAsync(500);
		expect(FakeHls.instances).toHaveLength(2);
		expect(video.paused).toBe(true);
		playLive();
		show();
		expect(video.paused).toBe(false);
		expect(engine.behindLive()).toBeLessThan(1);
	});

	it("returns to live from the recording once there's a live feed again", async () => {
		await runLive(6000);
		video.pause();
		engine.setLive(false);
		expect(engine.mode).toBe("dvr");
		engine.setLive(true);
		expect(engine.mode).toBe("live");
		expect(video.paused).toBe(false);
	});

	it("isn't watched any more once the player is gone", () => {
		const remove = vi.spyOn(document, "removeEventListener");
		engine.destroy();
		expect(remove).toHaveBeenCalledWith(
			"visibilitychange",
			expect.any(Function),
		);
	});

	it("isn't started over if it has ended since", async () => {
		await runLive(6000);
		video.pause();
		await video.play();
		state.paused = state.ended = true;
		show();
		expect(video.paused).toBe(true);
	});

	it("keeps its place if it was behind live before", async () => {
		await runLive(6000);
		engine.seekBy(-10);
		await run(1000);
		video.pause();
		await run(5000);
		await video.play();
		show();
		await run(1000);
		expect(engine.behindLive()).toBeCloseTo(15, 0);
	});

	it("isn't resumed before the tab is shown again", async () => {
		await runLive(6000);
		video.pause();
		document.dispatchEvent(new Event("visibilitychange"));
		expect(video.paused).toBe(true);
	});

	it.each([
		["before leaving", () => setHidden(false)],
		[
			"in picture-in-picture",
			() =>
				Object.defineProperty(document, "pictureInPictureElement", {
					configurable: true,
					value: video,
				}),
		],
		[
			"with a media key, with the sound on",
			() => {
				video.muted = false;
			},
		],
		[
			// Chrome doesn't pause a video there any more once it has been heard.
			"with a media key, after having had the sound on",
			async () => {
				video.muted = false;
				await run(500);
				video.muted = true;
			},
		],
	])("keeps its place if the viewer paused it %s", async (_, prepare) => {
		await runLive(6000);
		await prepare();
		video.pause();
		setHidden(true);
		await runLive(10_000);
		show();
		expect(video.paused).toBe(true);
		await video.play();
		await run(1000);
		expect(engine.behindLive()).toBeCloseTo(10, 0);
	});
});

describe("segments that don't load", () => {
	/** Time passes with playlists, but no media, arriving. */
	async function starve(ms: number, late = 0): Promise<void> {
		for (let t = 0; t < ms; t += 1000) {
			await vi.advanceTimersByTimeAsync(1000);
			FakeHls.last.loadPlaylist(livePlaylist({ late }));
		}
	}

	/** Unlike `livePlaylist()`, its segments stay where they are. Their lengths take turns. */
	function grid(...lengths: number[]): string {
		const segments: string[] = [];
		let start = NOW - 60_000;
		for (let i = 0; ; i++) {
			const length = lengths[i % lengths.length] ?? 0;
			const end = start + length * 1000;
			if (end > Date.now()) break;
			if (end > Date.now() - LIVE_WINDOW_S * 1000)
				segments.push(segment(start, length));
			start = end;
		}
		return `#EXTM3U\n#EXT-X-DATERANGE:ID="t",X-SERVER-TIME="${Date.now() / 1000}"\n${segments.join("\n")}`;
	}

	/** Loads playlists, but no media, until playback skips ahead. Returns the new position. */
	async function skipFrom(...lengths: number[]): Promise<number> {
		const before = state.currentTime;
		for (let t = 0; t < 25_000 && state.currentTime === before; t += 250) {
			await vi.advanceTimersByTimeAsync(250);
			FakeHls.last.loadPlaylist(grid(...lengths));
		}
		expect(state.currentTime).toBeGreaterThan(before);
		return state.currentTime;
	}

	/** Seconds from the frame on screen to the end of the newest finished segment. */
	const behind = () => engine.latency();

	beforeEach(async () => {
		create();
		playLive();
		await runLive(6000);
	});

	it("are skipped when that many are missing", async () => {
		// Something still arrives, but more slowly than it's produced.
		state.bufferedEnd = state.currentTime + 1;
		await starve(6000);
		expect(behind()).toBeCloseTo(8, 0);
		await starve(4000);
		expect(behind()).toBeLessThan(6);
	});

	it("are skipped sooner when playback has run dry", async () => {
		state.bufferedEnd = state.currentTime;
		await starve(3000);
		expect(behind()).toBeCloseTo(5, 0);
		await starve(3000);
		expect(behind()).toBeLessThan(5);
	});

	it.each([
		[2, 0],
		[2, 0.01],
		[2.1, 0],
		[4, 0],
	])(
		"are skipped together with the one that hangs (%s s, sound ends %s s early)",
		async (length, early) => {
			await run(4000);
			FakeHls.last.loadPlaylist(grid(length));
			const hanging = FakeHls.last.latestLevelDetails?.fragments.at(-1);
			if (!hanging) throw new Error("no segments");
			state.currentTime = state.bufferedEnd = hanging.start - early;
			const skipped = await skipFrom(length);
			// hls.js holds on to the request until the position is this far past its segment.
			expect(skipped).toBeGreaterThan(hanging.start + length + 0.25);
			// Near the start of a segment, because it's loaded from there anyway.
			const next = FakeHls.last.latestLevelDetails?.fragments.at(-1);
			expect(skipped - (next?.start ?? 0)).toBeCloseTo(0.3, 1);
		},
	);

	it("are skipped together with one that hangs and is shorter than the one before", async () => {
		await run(4000);
		let hanging: { start: number; duration: number } | undefined;
		while (hanging?.duration !== 3) {
			await vi.advanceTimersByTimeAsync(250);
			FakeHls.last.loadPlaylist(grid(5, 3, 5));
			hanging = FakeHls.last.latestLevelDetails?.fragments.at(-1);
		}
		state.currentTime = state.bufferedEnd = hanging.start;
		// hls.js requested it before it was finished, and takes it to be just as long.
		expect(await skipFrom(5, 3, 5)).toBeGreaterThan(hanging.start + 5 + 0.25);
	});

	it.each([
		[2, 6],
		[6, 10],
	])(
		"aren't skipped while loading them is quicker (%s s, %s s missing)",
		async (length, missing) => {
			await run(4000);
			FakeHls.last.loadPlaylist(grid(length));
			const last = FakeHls.last.latestLevelDetails?.fragments.at(-1);
			if (!last) throw new Error("no segments");
			const position = last.start + length - missing - 1;
			state.currentTime = position;
			state.bufferedEnd = position + 1;
			await vi.advanceTimersByTimeAsync(1000);
			expect(state.currentTime).toBe(position);
		},
	);

	it("don't count as delay once they're skipped", async () => {
		state.bufferedEnd = state.currentTime + 1;
		// Slowly enough for the delay to be measured.
		for (let i = 0; i < 22; i++) {
			state.currentTime += 0.6;
			state.bufferedEnd += 0.6;
			await starve(1000);
		}
		expect(behind()).toBeLessThan(8);
		state.bufferedEnd = LIVE_WINDOW_S + (Date.now() - NOW) / 1000;
		await runLive(2000);
		// So a pause right after that is one.
		video.pause();
		await runLive(8000);
		engine.play();
		const latency = engine.latency() ?? 0;
		await runLive(20_000);
		expect(engine.latency()).toBeCloseTo(latency, 0);
	});

	it("don't make playback count as live after they're skipped", async () => {
		// On a feed that's late itself, where that's further back.
		const late = 4;
		state.currentTime -= late;
		state.bufferedEnd = state.currentTime + 1;
		await starve(4000, late);
		state.currentTime = state.bufferedEnd;
		const position = state.currentTime;
		await starve(4000, late);
		expect(state.currentTime).toBeGreaterThan(position);
		state.bufferedEnd = LIVE_WINDOW_S - late + (Date.now() - NOW) / 1000;
		await runLive(2000, late);
		expect(engine.latency()).toBeGreaterThan(9);
		expect(engine.atLiveEdge()).toBe(false);
		// It catches up once it's known how late the feed is.
		await runLive(20_000, late);
		expect(engine.latency()).toBeLessThan(5);
	});

	it("aren't skipped over and over", async () => {
		state.bufferedEnd = state.currentTime;
		await starve(6000);
		// Where it went on, a little loads.
		state.currentTime += 1;
		state.bufferedEnd = state.currentTime;
		const position = state.currentTime;
		await starve(12_000);
		expect(state.currentTime).toBe(position);
		await starve(10_000);
		expect(state.currentTime).toBeGreaterThan(position + 10);
	});

	it("aren't skipped for a viewer who went back", async () => {
		engine.seekBy(-10);
		const position = state.currentTime;
		state.bufferedEnd = position;
		await starve(12_000);
		expect(state.currentTime).toBe(position);
	});

	it("aren't skipped at the end of the stream", async () => {
		const position = state.currentTime;
		state.bufferedEnd = position + 1;
		await vi.advanceTimersByTimeAsync(12_000);
		FakeHls.last.loadPlaylist(`${livePlaylist()}\n#EXT-X-ENDLIST`);
		await vi.advanceTimersByTimeAsync(1000);
		expect(state.currentTime).toBe(position);
	});

	it("aren't skipped before the first frame is shown", async () => {
		state.readyState = 0;
		state.currentTime = 0;
		state.bufferedEnd = 0;
		await starve(12_000);
		expect(state.currentTime).toBe(0);
	});
});

describe("going back a little", () => {
	/** Seconds behind the server of the frame on screen. */
	const behind = () => engine.latency() ?? Number.NaN;

	/** Plays live for a while, so that there's something to go back to. */
	async function watchLive(): Promise<void> {
		create();
		playLive();
		engine.setRecording(RECORDING);
		await runLive(20_000);
	}

	it("skips back within what's buffered, even past the live playlist", async () => {
		await watchLive();
		for (let i = 0; i < 3; i++) engine.seekBy(-10);
		expect(FakeHls.instances).toHaveLength(1);
		expect(behind()).toBeCloseTo(32, 0);
		await runLive(60_000);
		expect(engine.mode).toBe("live");
		expect(behind()).toBeCloseTo(32, 0);
	});

	it("keeps that position when a playlist arrives during the seek", async () => {
		await watchLive();
		engine.seekBy(-30);
		const target = state.currentTime;
		// Mid-seek, hls.js jumps to live if the position isn't in the new playlist.
		state.seeking = true;
		state.currentTime = target + 26;
		FakeHls.last.loadPlaylist(livePlaylist());
		expect(state.currentTime).toBe(target);

		state.seeking = false;
		await runLive(4000);
		expect(state.currentTime).toBeGreaterThan(target + 3);
	});

	it("doesn't go back there again later", async () => {
		await watchLive();
		engine.seekBy(-30);
		// The connection hangs until what's buffered has run out. hls.js then jumps to live.
		await run(25_000);
		state.seeking = true;
		state.currentTime += 50;
		const { currentTime } = state;
		FakeHls.last.loadPlaylist(livePlaylist());
		expect(state.currentTime).toBe(currentTime);
	});

	it("goes to the newer of two quick seeks", async () => {
		await watchLive();
		engine.seekBy(-30);
		state.seeking = true;
		engine.seekBy(15);
		const target = state.currentTime;
		FakeHls.last.loadPlaylist(livePlaylist());
		expect(state.currentTime).toBe(target);
	});

	it("gives a seek time to load before leaving the live feed", async () => {
		await watchLive();
		await run(1000);
		engine.seekBy(-24.5);
		state.bufferedStart = state.currentTime;
		state.bufferedEnd = state.currentTime + 1;
		FakeHls.last.loadPlaylist(livePlaylist());
		await run(1000);
		expect(engine.mode).toBe("live");
	});

	it("resumes where it was paused", async () => {
		await watchLive();
		video.pause();
		await runLive(30_000);
		expect(engine.mode).toBe("live");
		engine.play();
		await runLive(30_000);
		expect(engine.mode).toBe("live");
		expect(behind()).toBeCloseTo(32, 0);
	});

	it("moves a long pause to the recording once that has the position", async () => {
		await watchLive();
		video.pause();
		const paused = behind();
		await runLive(40_000);
		expect(engine.mode).toBe("live");
		await runLive(10_000);
		expect(engine.mode).toBe("dvr");
		const waited = (Date.now() - NOW) / 1000 - 20;
		expect(startsBehind(playRecording(47, 40))).toBeCloseTo(paused + waited, 0);
		expect(video.paused).toBe(true);
	});

	it("moves to the recording before the live buffer runs out", async () => {
		await watchLive();
		engine.seekBy(-28);
		await runLive(6000);
		expect(engine.mode).toBe("live");
		state.bufferedEnd = state.currentTime + 5;
		await run(250);
		expect(engine.mode).toBe("dvr");
	});

	it("stays in the recording when the live feed no longer has the position", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 36_000);
		playRecording(36, 34);
		await run(20_000);
		expect(engine.mode).toBe("dvr");
		expect(behind()).toBeCloseTo(36, 0);
	});

	it("waits at the recording's end when it doesn't have the position yet", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 36_000);
		expect(startsBehind(playRecording(42, 40))).toBeCloseTo(42, 0);

		// Again, now with the recording loaded.
		state.currentTime -= 100;
		const { currentTime } = state;
		engine.seekToDate(Date.now() - 36_000);
		expect(engine.mode).toBe("dvr");
		expect(state.currentTime).toBeCloseTo(currentTime + 100, 0);
		// Skipping ahead from there does something.
		engine.seekBy(6);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive(24))).toBeCloseTo(24, 0);
	});

	it("skips ahead to live from there while paused", () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording(60, 40);
		// Real segments don't start on whole microseconds.
		for (const f of FakeHls.last.latestLevelDetails?.fragments ?? [])
			f.start += 7 / 90_000;
		video.pause();
		engine.seekToDate(Date.now() - 36_000);
		expect(engine.mode).toBe("dvr");
		engine.seekToDate(Date.now() - 36_000);
		expect(engine.mode).toBe("live");
		expect(video.paused).toBe(true);
	});

	it("doesn't skip ahead to live when going back", () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 50_000);
		// This recording stopped growing, and nothing of it has been shown yet.
		FakeHls.last.parseManifest(HEIGHTS);
		FakeHls.last.loadPlaylist(recordingPlaylist(100));
		state.currentTime = (Date.now() - STREAM_START) / 1000 - 102;
		engine.seekBy(-10);
		expect(engine.mode).toBe("dvr");
	});

	it("waits in the recording when live would drop the position soon", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording(22, 20);
		await run(10_000);
		expect(engine.mode).toBe("dvr");
	});

	it("waits in the recording after a connection that hung", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording(46, 40);
		// The recording grew meanwhile, but its playlist couldn't be read.
		await vi.advanceTimersByTimeAsync(25_000);
		await run(4000);
		expect(engine.mode).toBe("dvr");
	});

	it("starts as far back as is safe when live is about to drop the position", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.seekToDate(Date.now() - 28_000);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive(24))).toBeCloseTo(24, 0);
		await run(10_000);
		expect(behind()).toBeCloseTo(24, 0);
	});

	it("does the same without the server's clock", () => {
		create();
		playLive(2, livePlaylist({ serverTime: false }));
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.seekToDate(Date.now() - 28_000);
		const playlist = playLive(24, livePlaylist({ serverTime: false }));
		expect(startsBehind(playlist)).toBeCloseTo(24, 0);
	});

	it("gets a viewer who is catching up to live, skipping as little as possible", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 40_000);
		playRecording(40, 34);
		engine.setRate(1.5);
		await run(10_000);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive(24))).toBeCloseTo(24, 0);
		await run(4000);
		expect(engine.rate).toBe(1.5);
		expect(behind()).toBeCloseTo(22, 0);
	});

	it("goes to the live feed when the recording has stopped growing", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 80_000);
		playRecording(80, 70);
		await run(10_000);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive(24))).toBeCloseTo(24, 0);
	});

	it("doesn't go back to a recording that has stopped growing", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 80_000);
		playRecording(80, 70);
		await run(10_000);
		playLive(24);
		await run(6000);
		state.currentTime -= 4;
		state.bufferedEnd = state.currentTime + 3;
		FakeHls.last.loadPlaylist(livePlaylist());
		await run(1000);
		expect(engine.mode).toBe("live");
		video.pause();
		await runLive(30_000);
		expect(engine.mode).toBe("live");
		engine.setQuality("480p60");
		expect(engine.mode).toBe("live");
	});

	it("doesn't get stuck in slow motion at the end of such a recording", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 80_000);
		playRecording(80, 70);
		engine.setRate(0.5);
		await run(20_000);
		expect(engine.mode).toBe("live");
		expect(engine.rate).toBe(0.5);
	});

	it("asks for a new live playlist when the old one has expired", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 40_000);
		playRecording(40, 34);
		engine.setRate(1.5);
		await run(10_000);
		expect(FakeHls.last.url).toBe("https://live.example/old.m3u8");
		connectionLost();
		FakeHls.last.fail("networkError", "manifestLoadError", 403);
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeHls.last.url).toBe("https://live.example/new.m3u8");
		expect(startsBehind(playLive(24))).toBeCloseTo(24, 0);
	});

	it("moves to the recording when something empties the live buffer", async () => {
		await watchLive();
		engine.seekBy(-30);
		engine.setQuality("480p60");
		expect(engine.mode).toBe("dvr");

		engine.destroy();
		FakeHls.instances = [];
		await watchLive();
		engine.seekBy(-30);
		FakeHls.last.fail("mediaError", "bufferAppendError");
		expect(FakeHls.instances[0]?.recoverMediaError).not.toHaveBeenCalled();
		expect(engine.mode).toBe("dvr");
	});

	it("knows what live still has when its last playlist is a few seconds old", async () => {
		await watchLive();
		engine.seekBy(-28);
		await run(5000);
		engine.setQuality("480p60");
		expect(engine.mode).toBe("dvr");
	});

	it("changes the quality within the live feed while that has the position", async () => {
		await watchLive();
		engine.seekBy(-25);
		engine.setQuality("480p60");
		expect(FakeHls.instances).toHaveLength(1);
		expect(FakeHls.last.levels[FakeHls.last.currentLevel]?.height).toBe(480);
		engine.seekBy(-5);
		engine.setQuality("auto");
		expect(engine.mode).toBe("dvr");
	});

	it("keeps the live buffer when choosing the quality that's playing", async () => {
		await watchLive();
		engine.seekBy(-30);
		engine.setQuality("auto");
		engine.setQuality(engine.quality().playing ?? "");
		expect(FakeHls.instances).toHaveLength(1);
	});

	it("resumes in the live feed after a short outage", async () => {
		await watchLive();
		engine.seekBy(-13);
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(0);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive(15))).toBeCloseTo(15, 0);
	});

	it("resumes in the recording after an outage longer than the live feed holds", async () => {
		await watchLive();
		engine.seekBy(-15);
		const position = Date.now() - 17_000;
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(0);
		FakeHls.last.parseManifest(HEIGHTS);
		await vi.advanceTimersByTimeAsync(30_000);
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(2000);
		expect(engine.mode).toBe("dvr");
		expect(startsBehind(playRecording(49))).toBeCloseTo(
			(Date.now() - position) / 1000,
			0,
		);
	});
});

describe("seeking while something loads", () => {
	beforeEach(() => {
		create();
		playLive();
		engine.setRecording(RECORDING);
	});

	it("goes to the latest position asked for", () => {
		engine.seekToDate(Date.now() - 3_000_000);
		engine.seekToDate(Date.now() - 1_800_000);
		expect(FakeHls.instances).toHaveLength(2);
		expect(startsBehind(playRecording(1800))).toBeCloseTo(1800, 0);
	});

	it("goes to the live feed for a position near live", () => {
		engine.seekToDate(Date.now() - 1_200_000);
		engine.seekToDate(Date.now() - 12_000);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive(12))).toBeCloseTo(12, 0);
	});

	it("stays with the live feed when skipping back as it loads", () => {
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.seekToDate(Date.now() - 16_000);
		engine.seekBy(-10);
		expect(FakeHls.instances).toHaveLength(3);
		expect(startsBehind(playLive(24))).toBeCloseTo(24, 0);
	});

	it("goes far back right after going live", () => {
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.goLive();
		engine.seekBy(-600);
		expect(engine.mode).toBe("dvr");
		expect(startsBehind(playRecording())).toBeCloseTo(602, 0);
	});

	it("tries the live feed again after it failed", () => {
		for (let i = 0; i < 3; i++)
			FakeHls.last.fail("mediaError", "bufferAppendError");
		expect(engine.error).toBe("Playback failed");
		engine.seekToDate(Date.now() - 12_000);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive(12))).toBeCloseTo(12, 0);
	});

	it("goes back to the recording when the live feed never worked", async () => {
		engine.destroy();
		create({ refreshLiveUrl: async () => null });
		engine.setRecording(RECORDING);
		FakeHls.last.fail("networkError", "manifestLoadError", 403);
		await vi.advanceTimersByTimeAsync(0);
		playRecording();
		for (let i = 0; i < 3; i++)
			FakeHls.last.fail("mediaError", "bufferAppendError");
		expect(engine.error).toBe("Playback failed");
		engine.seekToDate(Date.now() - 1_200_000);
		expect(engine.mode).toBe("dvr");
	});

	it("doesn't carry a position over to the next source", () => {
		// Browsers apply a position set this early once something has loaded.
		connectionLost();
		engine.seekToDate(Date.now() - 15_000);
		expect(state.defaultStart).toBeGreaterThan(0);
		engine.seekToDate(Date.now() - 600_000);
		expect(state.defaultStart).toBe(0);
	});

	it("goes to the very start while the recording loads", () => {
		engine.seekToDate(Date.now() - 600_000);
		FakeHls.last.parseManifest(HEIGHTS);
		FakeHls.last.loadPlaylist(recordingPlaylist());
		engine.seekToDate(STREAM_START);
		// Browsers ignore 0 here.
		expect(state.defaultStart).toBeGreaterThan(0);
		expect(state.defaultStart).toBeLessThan(0.1);
	});

	it("plays the start of the recording without reloading", async () => {
		engine.seekToDate(STREAM_START);
		playRecording(3600);
		await run(8000);
		expect(FakeHls.instances).toHaveLength(2);
	});

	it("tries the recording again after it failed", () => {
		engine.seekToDate(Date.now() - 3_000_000);
		for (let i = 0; i < 3; i++)
			FakeHls.last.fail("mediaError", "bufferAppendError");
		expect(engine.error).toBe("Playback failed");
		engine.seekToDate(Date.now() - 1_800_000);
		expect(engine.mode).toBe("dvr");
		expect(engine.error).toBeNull();
		expect(startsBehind(playRecording(1800))).toBeCloseTo(1800, 0);
	});

	it("uses the recording when the live playlist is too old to have the position", async () => {
		await vi.advanceTimersByTimeAsync(60_000);
		engine.seekToDate(Date.now() - 20_000);
		expect(engine.mode).toBe("dvr");
	});

	it("adds up quick skips", () => {
		state.bufferedStart = 25;
		for (let i = 0; i < 6; i++) engine.seekBy(-10);
		expect(startsBehind(playRecording(62))).toBeCloseTo(62, 0);

		// Seeking to a part that isn't buffered drops the current frame.
		state.readyState = 1;
		for (let i = 0; i < 6; i++) engine.seekBy(-10);
		state.readyState = 4;
		expect(engine.latency()).toBeCloseTo(122, 0);
	});

	it("adds up skips while the live feed loads", () => {
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.seekToDate(Date.now() - 14_000);
		expect(engine.mode).toBe("live");
		engine.seekBy(-5);
		expect(FakeHls.instances).toHaveLength(3);
		expect(startsBehind(playLive(19))).toBeCloseTo(19, 0);
	});

	it("goes live when asked to while the live feed loads elsewhere", () => {
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.seekToDate(Date.now() - 14_000);
		engine.goLive();
		expect(startsBehind(playLive())).toBeCloseTo(2, 0);
	});

	it("shows where it's going", () => {
		engine.seekToDate(Date.now() - 600_000);
		expect(engine.timeline()?.position).toBe(Date.now() - 600_000);
		expect(engine.behindLive()).toBeCloseTo(598, 0);
		expect(engine.atLiveEdge()).toBe(false);
		playRecording();

		engine.goLive();
		expect(engine.behindLive()).toBe(0);
		expect(engine.atLiveEdge()).toBe(true);
	});

	it("still shows it when paused before that has loaded", async () => {
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.goLive();
		FakeHls.last.parseManifest(HEIGHTS);
		FakeHls.last.loadPlaylist(livePlaylist());
		await vi.advanceTimersByTimeAsync(2000);
		video.pause();
		expect(engine.behindLive()).toBeCloseTo(2, 0);

		playLive(20);
		engine.goLive();
		state.readyState = 1;
		video.pause();
		expect(engine.behindLive()).toBeCloseTo(0, 0);
	});

	it("skips back from live right after going there", () => {
		engine.seekBy(-15);
		engine.goLive();
		state.readyState = 1;
		expect(engine.behindLive()).toBe(0);
		engine.seekBy(-10);
		state.readyState = 4;
		expect(engine.latency()).toBeCloseTo(12, 0);
	});
});

describe("the end of the stream", () => {
	beforeEach(() => {
		create();
		engine.setRecording(RECORDING);
	});

	it("shows the end of the recording, not its start", () => {
		playLive(0);
		state.ended = true;
		video.pause();
		engine.setLive(false);
		const playlist = playRecording(4, 2);
		expect(playlist).toContain("#EXT-X-ENDLIST");
		expect(startsBehind(playlist)).toBeCloseTo(4, 0);
		expect(video.paused).toBe(true);
	});

	it("shows the end when nothing had played yet", () => {
		engine.setLive(false);
		expect(startsBehind(playRecording(4, 2))).toBeCloseTo(4, 0);
	});

	it("tries the recording again after it failed, not the live feed", () => {
		playLive();
		engine.setLive(false);
		playRecording(4, 2);
		for (let i = 0; i < 3; i++)
			FakeHls.last.fail("mediaError", "bufferAppendError");
		engine.seekToDate(Date.now() - 10_000);
		expect(engine.mode).toBe("dvr");
	});

	it("stays in the recording when skipping past its end", () => {
		playLive();
		engine.setLive(false);
		playRecording(4, 2);
		engine.seekBy(10);
		engine.seekBy(10);
		expect(FakeHls.instances).toHaveLength(2);
	});

	it("goes back to live when it turns out not to have ended", async () => {
		playLive();
		engine.setLive(false);
		playRecording(32, 30);
		await run(2000);
		state.ended = true;
		video.pause();
		await vi.advanceTimersByTimeAsync(58_000);
		engine.setLive(true);
		expect(engine.mode).toBe("live");
		expect(startsBehind(playLive())).toBeCloseTo(2, 0);
		expect(video.paused).toBe(false);
	});

	it("goes back to live even if loading the recording failed at first", async () => {
		playLive();
		engine.setLive(false);
		FakeHls.last.fail("networkError", "manifestLoadError");
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeHls.instances).toHaveLength(3);
		engine.setLive(true);
		expect(engine.mode).toBe("live");
	});

	it("plays again when the stream is back and there was no recording", () => {
		playLive();
		engine.setLive(false);
		FakeHls.last.fail("networkError", "manifestLoadError", 404);
		expect(engine.error).toBe("Playback failed");
		engine.setLive(true);
		expect(engine.mode).toBe("live");
		expect(video.paused).toBe(false);
	});

	it("keeps a viewer who was a little behind live there", async () => {
		playLive();
		await run(2000);
		engine.seekBy(-15);
		engine.setLive(false);
		playRecording(32, 30);
		await run(2000);
		state.ended = true;
		video.pause();
		engine.setLive(true);
		expect(engine.mode).toBe("dvr");
		expect(video.paused).toBe(false);
	});

	it("goes back to live after a double click meanwhile", async () => {
		playLive();
		engine.setLive(false);
		playRecording(32, 30);
		await run(2000);
		video.pause();
		await run(250);
		engine.play();
		engine.setLive(true);
		expect(engine.mode).toBe("live");
	});

	it("leaves a viewer who chose slow motion meanwhile where they are", async () => {
		playLive();
		engine.setLive(false);
		playRecording(32, 30);
		await run(2000);
		engine.setRate(0.5);
		engine.setLive(true);
		expect(engine.mode).toBe("dvr");
	});

	it("leaves a viewer who paused meanwhile where they are", async () => {
		playLive();
		engine.setLive(false);
		playRecording(32, 30);
		await run(2000);
		video.pause();
		engine.setLive(true);
		expect(engine.mode).toBe("dvr");
		expect(video.paused).toBe(true);
	});

	it("leaves a viewer who had moved away from live where they are", async () => {
		playLive();
		engine.setLive(false);
		playRecording(32, 30);
		await run(2000);
		engine.seekBy(-600);
		engine.setLive(true);
		expect(engine.mode).toBe("dvr");
		// hls.js stopped refreshing a recording it was told is complete.
		const playlist = playRecording(632);
		expect(FakeHls.instances).toHaveLength(3);
		expect(playlist).not.toContain("#EXT-X-ENDLIST");
		expect(startsBehind(playlist)).toBeCloseTo(632, 0);
	});
});

describe("a new stream of the same channel", () => {
	it("goes on in the live feed that's playing already", async () => {
		create();
		engine.setRecording(RECORDING);
		playLive();
		await run(2000);
		engine.setLive(false);
		FakeHls.last.loadPlaylist(recordingPlaylist());
		engine.setLive(true);
		playLive();
		await run(2000);
		const loads = FakeHls.instances.length;

		const start = Date.now() - 20_000;
		expect(engine.continueAs(start)).toBe(true);
		expect(FakeHls.instances).toHaveLength(loads);
		expect(engine.hasRecording).toBe(false);
		expect(engine.timeline()?.start).toBe(start);
		// Where the old stream's recording ended says nothing about this one.
		engine.setLive(false);
		expect(engine.timeline()).toBeNull();
	});

	it("is playing once something from after its start has loaded", () => {
		create();
		playLive();
		expect(engine.continueAs(Date.now())).toBe(false);
		expect(engine.continueAs(Date.now() - 1)).toBe(true);
	});

	it("is live, even if the last one had ended", () => {
		create();
		playLive();
		engine.setLive(false);
		expect(engine.continueAs(Date.now() - 20_000)).toBe(true);
		expect(engine.live).toBe(true);
	});

	it("uses its own recording, although the last one's had stopped growing", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 80_000);
		playRecording(80, 70);
		await run(10_000);
		playLive(24);
		await run(1000);
		expect(engine.mode).toBe("live");

		engine.continueAs(Date.now() - 30_000);
		engine.setRecording("https://rec.example/next.m3u8");
		video.pause();
		await runLive(30_000);
		expect(FakeHls.last.url).toBe("https://rec.example/next.m3u8");
	});

	it.each([
		["the live feed is still the old one", 0, () => {}],
		["nothing has loaded yet", 20_000, () => create()],
		[
			"the viewer is in the recording",
			3_000_000,
			() => {
				engine.setRecording(RECORDING);
				engine.seekToDate(Date.now() - 600_000);
				playRecording();
			},
		],
	])("needs another engine when %s", (_name, age, prepare) => {
		create();
		playLive();
		const first = engine;
		prepare();
		expect(engine.continueAs(Date.now() - age)).toBe(false);
		if (first !== engine) first.destroy();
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

	it("is made up for as soon as a connection that hung is back", async () => {
		create();
		playLive();
		await runLive(20_000);
		state.bufferedEnd = state.currentTime;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(engine.latency()).toBeCloseTo(22, 0);
		state.bufferedEnd = LIVE_WINDOW_S + (Date.now() - NOW) / 1000;
		await run(500);
		expect(engine.latency()).toBeLessThan(3);
	});

	/** Nothing arrives for 7 of 13 seconds, then everything. Returns how long playback was dry. */
	async function drop(): Promise<number> {
		let dry = 0;
		for (let t = 0; t < 7000; t += 250) {
			if (state.currentTime < state.bufferedEnd) state.currentTime += 0.25;
			else dry += 250;
			await vi.advanceTimersByTimeAsync(250);
		}
		state.bufferedEnd = LIVE_WINDOW_S + (Date.now() - NOW) / 1000;
		await runLive(6000);
		return dry;
	}

	it("grows while the connection keeps dropping, to play through it", async () => {
		create();
		playLive();
		await runLive(20_000);
		expect(await drop()).toBeGreaterThan(4000);
		expect(engine.latency()).toBeLessThan(3);
		expect(await drop()).toBeGreaterThan(4000);
		expect(engine.latency()).toBeGreaterThan(6);
		expect(await drop()).toBe(0);
		await runLive(20_000);
		expect(engine.latency()).toBeLessThan(3);
	});

	it("isn't mistaken for live after a slow connection caught up", async () => {
		create();
		playLive();
		// Before the delay has been measured for long enough to aim for it.
		state.currentTime -= 6;
		state.bufferedEnd = state.currentTime + 0.5;
		await runLive(4000);
		state.bufferedEnd = LIVE_WINDOW_S + (Date.now() - NOW) / 1000;
		await runLive(14_000);
		expect(engine.latency()).toBeLessThan(3);
		video.pause();
		await runLive(6000);
		engine.play();
		await runLive(20_000);
		expect(engine.latency()).toBeGreaterThan(7);
	});

	it("is made up for again when the connection is slow twice in a row", async () => {
		create();
		playLive();
		await runLive(8000);
		for (let i = 0; i < 2; i++) {
			state.currentTime -= 6;
			state.bufferedEnd = state.currentTime + 0.5;
			await runLive(4000);
			expect(engine.latency()).toBeGreaterThan(7);
			state.bufferedEnd = LIVE_WINDOW_S + (Date.now() - NOW) / 1000;
			await runLive(4000);
			expect(engine.latency()).toBeLessThan(3);
		}
	});

	it("isn't aimed closer than the feed allows after a moment of wrong dates", async () => {
		create();
		playLive();
		state.currentTime -= 3;
		state.bufferedEnd = state.currentTime + 1;
		await runLive(20_000);
		expect(engine.behindLive()).toBeLessThan(1);
		// As when the quality changes: the playlist isn't in line with what's playing yet.
		const segments = FakeHls.last.latestLevelDetails?.fragments ?? [];
		for (const s of segments) s.start -= 7;
		await run(250);
		expect(engine.latency()).toBeLessThan(0);
		for (const s of segments) s.start += 7;
		await run(250);
		expect(engine.latency()).toBeCloseTo(5, 0);
		expect(engine.behindLive()).toBeLessThan(1);
	});

	/** Starts, and soon after only has half a second buffered for a while, 8 seconds behind live. */
	async function slowStart(): Promise<void> {
		create();
		playLive();
		await runLive(2000);
		state.currentTime -= 6;
		state.bufferedEnd = state.currentTime + 0.5;
		await runLive(4000);
		state.bufferedEnd = LIVE_WINDOW_S + (Date.now() - NOW) / 1000;
	}

	it("is measured afresh as soon as a slow connection has caught up", async () => {
		await slowStart();
		await runLive(20_000);
		// All of it has been good since, so there's room to go closer than at the start.
		expect(engine.latency()).toBeLessThan(2);
		expect(video.playbackRate).toBe(1.03);
	});

	it("isn't taken for live when hls.js jumps ahead by itself", async () => {
		await slowStart();
		state.currentTime += 3;
		await runLive(2000);
		expect(engine.latency()).toBeCloseTo(5, 0);
		expect(engine.behindLive()).toBeCloseTo(3, 0);
	});

	it("grows by playing more slowly when media arrives later, with stalls", async () => {
		create();
		playLive();
		await runLive(20_000);
		const latency = engine.latency() ?? 0;
		state.bufferedEnd = state.currentTime + 0.3;
		for (let i = 0; i < 3; i++) video.dispatchEvent(new Event("waiting"));
		await runLive(8000);
		expect(video.playbackRate).toBe(0.97);
		await runLive(20_000);
		expect(engine.latency()).toBeGreaterThan(latency + 0.3);
	});

	it("is right in segments that Kick hasn't dated yet", () => {
		create();
		const next = "#EXT-X-PREFETCH:https://cdn.example/later.ts";
		playLive(2, `${livePlaylist({ late: 8 })}\n${next}`);
		// Loading the first of the two showed that it's 2s longer than the one before it.
		const second = FakeHls.last.latestLevelDetails?.fragments.at(-1);
		if (!second) throw new Error("no segments");
		second.start += 2;
		state.currentTime = second.start + 1;
		expect(engine.latency()).toBeCloseTo(8 - (4 + 2 + 1), 1);
	});

	it("is right just after a quality change, when the playlist isn't in line yet", () => {
		create();
		playLive();
		const hls = FakeHls.last;
		for (const f of hls.latestLevelDetails?.fragments ?? []) f.start -= 20;
		// hls.js still has the segment on screen, with the date that it had.
		hls.playingDateError = -20;
		expect(engine.latency()).toBeCloseTo(2, 1);
	});

	it("doesn't grow when the viewer goes to live right after a rough patch", async () => {
		create();
		playLive();
		await runLive(20_000);
		for (let i = 0; i < 4; i++) video.dispatchEvent(new Event("waiting"));
		const position = state.currentTime;
		engine.goLive();
		expect(state.currentTime).toBe(position);
	});

	it("isn't aimed too low when a late feed catches up for a moment", async () => {
		create();
		playLive(2, livePlaylist({ late: 20 }));
		await runLive(20_000, 20);
		expect(engine.atLiveEdge()).toBe(true);
		FakeHls.last.loadPlaylist(livePlaylist({ late: 8 }));
		await run(250);
		expect(engine.atLiveEdge()).toBe(true);
	});

	it("is held as low as a feed allows that's late itself", async () => {
		create();
		playLive(2, livePlaylist({ late: 20 }));
		await runLive(20_000, 20);
		expect(engine.atLiveEdge()).toBe(true);
		state.currentTime -= 12;
		expect(engine.atLiveEdge()).toBe(false);
		await run(500);
		expect(engine.atLiveEdge()).toBe(true);
		expect(engine.latency()).toBeCloseTo(21, 0);
		video.dispatchEvent(new Event("waiting"));
		expect(engine.atLiveEdge()).toBe(true);

		// The next feed may not be late.
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(500);
		const start = startsBehind(FakeHls.last.loadPlaylist(livePlaylist()));
		expect(start).toBeCloseTo(10, 0);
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

	it("is kept from the recording into the live feed", async () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		engine.setRate(1.5);
		engine.seekToDate(Date.now() - 18_000);
		await run(1000);
		expect(engine.rate).toBe(1.5);
		playLive(19);
		await run(2000);
		expect(engine.rate).toBe(1.5);
		expect(engine.latency()).toBeCloseTo(18, 0);
	});

	it("is kept while a position behind live loads", async () => {
		create();
		playLive(12);
		engine.setRate(1.5);
		engine.seekBy(-10);
		state.readyState = 1;
		state.bufferedStart = state.currentTime + 5;
		await run(1000);
		expect(engine.rate).toBe(1.5);
		state.readyState = 4;
		state.bufferedStart = 0;
		// A short dip in the buffer.
		state.bufferedEnd = state.currentTime + 0.6;
		await run(250);
		expect(engine.rate).toBe(1.5);
	});

	it("is kept further back when the connection can't keep up", async () => {
		create();
		playLive(16);
		engine.setRate(1.5);
		await run(6000);
		for (let i = 0; i < 6; i++) {
			video.dispatchEvent(new Event("waiting"));
			await run(500);
		}
		expect(engine.rate).toBe(1.5);
	});

	it("is kept through a single stall, even after a rough patch", async () => {
		create();
		playLive();
		await run(6000);
		for (let i = 0; i < 4; i++) {
			video.dispatchEvent(new Event("waiting"));
			await run(500);
		}
		await runLive(60_000);
		engine.seekBy(-6);
		engine.setRate(1.5);
		await run(1000);
		video.dispatchEvent(new Event("waiting"));
		await run(500);
		expect(engine.rate).toBe(1.5);
	});

	it.each([0, 20])(
		"goes back to normal when a slow feed that's %i s late keeps running dry",
		async (late) => {
			create();
			playLive(2, livePlaylist({ late }));
			await runLive(16_000, late);
			engine.seekBy(-6);
			engine.setRate(1.5);
			await run(6000);
			const stall = async () => {
				video.dispatchEvent(new Event("waiting"));
				await run(500);
			};
			await stall();
			expect(engine.rate).toBe(1.5);
			for (let i = 0; i < 4; i++) await stall();
			expect(engine.rate).toBe(1);
			// The rest of the gap closes little by little.
			await runLive(60_000, late);
			expect(engine.behindLive()).toBeLessThan(1);
		},
	);

	it.each([true, false])(
		"goes back to normal on reaching live (server time: %s)",
		async (serverTime) => {
			create();
			playLive(12, livePlaylist({ serverTime }));
			engine.setRate(1.5);
			for (let i = 0; i < 60 && engine.rate !== 1; i++) {
				await run(500);
				state.currentTime = Math.min(state.currentTime, state.bufferedEnd);
			}
			expect(engine.rate).toBe(1);
			expect(engine.behindLive()).toBeLessThan(2);
		},
	);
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

	it("is taken back from hls.js after a segment that failed", async () => {
		create();
		playLive();
		const hls = FakeHls.last;
		hls.loadLevel = -1;
		hls.emit(FakeHls.Events.FRAG_BUFFERED);
		expect(loading()).toBe(720);

		// If that fails too, not again right away.
		const isTakenBack = async (seconds: number) => {
			hls.loadLevel = -1;
			await runLive(seconds * 1000);
			hls.emit(FakeHls.Events.FRAG_BUFFERED);
			return hls.loadLevel !== -1;
		};
		expect(await isTakenBack(50)).toBe(false);
		expect(await isTakenBack(12)).toBe(true);
		// And if it keeps failing, even later.
		expect(await isTakenBack(230)).toBe(false);
		expect(await isTakenBack(12)).toBe(true);
		// Unless the viewer chooses one.
		engine.setQuality("480p60");
		expect(await isTakenBack(2)).toBe(true);
	});

	it("goes back to the chosen one after a segment that failed", () => {
		create({ quality: "480p60" });
		playLive();
		FakeHls.last.loadLevel = -1;
		FakeHls.last.emit(FakeHls.Events.FRAG_BUFFERED);
		expect(loading()).toBe(480);
	});

	it("is left to hls.js when the browser can't decode the chosen one", async () => {
		create();
		playLive();
		const hls = FakeHls.last;
		hls.resetMedia();
		expect(loading()).toBe(720);
		await run(2000);
		hls.resetMedia();
		await run(70_000);
		hls.emit(FakeHls.Events.FRAG_BUFFERED);
		expect(hls.loadLevel).toBe(-1);

		// Until the viewer chooses another.
		engine.setQuality("480p60");
		hls.loadLevel = -1;
		hls.emit(FakeHls.Events.FRAG_BUFFERED);
		expect(loading()).toBe(480);
	});

	it("is taken back in a new source, even if the last one couldn't be decoded", async () => {
		create();
		playLive();
		FakeHls.last.resetMedia();
		await run(2000);
		FakeHls.last.resetMedia();
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(500);
		playLive();
		FakeHls.last.loadLevel = -1;
		FakeHls.last.emit(FakeHls.Events.FRAG_BUFFERED);
		expect(loading()).toBe(720);
	});

	it("is left to hls.js in the recording", () => {
		create();
		playLive();
		engine.setRecording(RECORDING);
		engine.seekToDate(Date.now() - 600_000);
		playRecording();
		expect(FakeHls.last.loadLevel).toBe(-1);
	});

	it("comes back up at once for a new stream", async () => {
		state.clientHeight = 1080;
		create();
		playLive();
		await run(6000);
		await stall(6);
		await run(125_000);
		await stall(6);
		expect(loading()).toBe(720);
		expect(engine.continueAs(Date.now() - 20_000)).toBe(true);
		expect(loading()).toBe(1080);

		// It doesn't wait longer because of the last stream's stalls, either.
		await stall(6);
		expect(loading()).toBe(720);
		await run(125_000);
		expect(loading()).toBe(1080);
	});
});
