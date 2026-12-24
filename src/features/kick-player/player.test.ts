import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeHls } from "../../test/fake-hls";
import { createFakeVideo, FakeResizeObserver } from "../../test/fake-video";
import { GM_setValue, resetGmStub, setXhrHandler } from "../../test/gm-stub";
import { KickPlayer } from "./player";

vi.mock("hls.js", async () => ({
	default: (await import("../../test/fake-hls")).FakeHls,
}));

const RECORDING = "https://rec.example/master.m3u8";

let player: KickPlayer;
let video: HTMLVideoElement;
let state: ReturnType<typeof createFakeVideo>["state"];

const message = () =>
	player.root.querySelector<HTMLElement>(".bdgg-kp__message");

/** What Kick says from now on. Without an id, the channel is offline. */
function serveChannel(id: number | null): void {
	setXhrHandler((url) =>
		new URL(url).pathname.endsWith("/videos")
			? { status: 200, body: [{ id, is_live: true, video: { uuid: "v" } }] }
			: {
					status: 200,
					body: {
						playback_url: "https://live.example/a.m3u8",
						livestream: id === null ? null : { id, is_live: true },
					},
				},
	);
}

async function startPlayer(): Promise<void> {
	player = new KickPlayer("destiny", () => {});
	video = player.root.querySelector("video") as HTMLVideoElement;
	({ state } = createFakeVideo(video));
	await player.start();
}

const nextPoll = () => vi.advanceTimersByTimeAsync(60_000);

beforeEach(async () => {
	vi.useFakeTimers();
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
	resetGmStub();
	FakeHls.instances = [];
	serveChannel(1);
	await startPlayer();
});

afterEach(() => {
	player.destroy();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("keeps trying while Kick can't be reached", async () => {
	setXhrHandler(() => null);
	FakeHls.last.fail("networkError", "levelLoadError");
	await vi.advanceTimersByTimeAsync(30_000);
	expect(message()?.textContent).toContain("Retrying");

	serveChannel(1);
	await vi.advanceTimersByTimeAsync(15_000);
	expect(FakeHls.instances).toHaveLength(2);
});

it("stops when Kick refuses, until it says that the stream is live", async () => {
	setXhrHandler(() => ({ status: 403, body: {} }));
	FakeHls.last.fail("networkError", "levelLoadError");
	await vi.advanceTimersByTimeAsync(60_000);
	expect(message()?.textContent).toContain("Playback failed");
	expect(FakeHls.instances).toHaveLength(1);

	serveChannel(1);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(FakeHls.instances).toHaveLength(2);
	expect(message()?.hidden).toBe(true);
});

it("still offers to unmute after a new stream starts", async () => {
	const unmute = player.root.querySelector<HTMLElement>(".bdgg-kp__unmute");
	vi.mocked(video.play).mockRejectedValueOnce(
		new DOMException("no sound without a click", "NotAllowedError"),
	);
	serveChannel(2);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(FakeHls.instances).toHaveLength(2);
	expect(video.muted).toBe(true);
	expect(unmute?.hidden).toBe(false);

	serveChannel(3);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(FakeHls.instances).toHaveLength(3);
	expect(unmute?.hidden).toBe(false);
});

it("doesn't play a new stream for a viewer who had paused the last one", async () => {
	video.pause();
	serveChannel(null);
	await nextPoll();
	serveChannel(2);
	await nextPoll();
	expect(FakeHls.instances).toHaveLength(2);
	expect(video.paused).toBe(true);

	// Nor the one after that, when it fails at once and Kick refuses.
	serveChannel(3);
	await nextPoll();
	expect(FakeHls.instances).toHaveLength(3);
	setXhrHandler(() => ({ status: 403, body: {} }));
	FakeHls.last.fail("networkError", "manifestLoadError");
	await vi.advanceTimersByTimeAsync(0);
	expect(message()?.textContent).toContain("Playback failed");
	serveChannel(3);
	await nextPoll();
	expect(FakeHls.instances).toHaveLength(4);
	expect(video.paused).toBe(true);

	video.play();
	serveChannel(4);
	await nextPoll();
	expect(FakeHls.instances).toHaveLength(5);
	expect(video.paused).toBe(false);
});

it("plays a new stream after the browser had paused a muted video in the background", async () => {
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
	video.muted = true;
	video.pause();
	serveChannel(2);
	await nextPoll();
	expect(video.paused).toBe(false);

	// With sound, only the viewer pauses there, for example with a media key.
	video.muted = false;
	video.pause();
	serveChannel(3);
	await nextPoll();
	expect(video.paused).toBe(true);
	hidden.mockRestore();

	// Nor does the browser do it in a visible tab.
	await video.play();
	video.muted = true;
	video.pause();
	serveChannel(4);
	await nextPoll();
	expect(video.paused).toBe(true);
});

it("plays a new stream after the last one had failed", async () => {
	setXhrHandler(() => ({ status: 403, body: {} }));
	FakeHls.last.fail("networkError", "levelLoadError");
	await vi.advanceTimersByTimeAsync(1000);
	expect(message()?.textContent).toContain("Playback failed");
	serveChannel(2);
	await nextPoll();
	expect(FakeHls.instances).toHaveLength(2);
	expect(video.paused).toBe(false);
});

it.each([true, false])(
	"plays a new stream for a viewer who had watched the last one to its end (recording: %s)",
	async (recorded) => {
		if (recorded)
			vi.stubGlobal("fetch", async () =>
				Response.json({ data: { source: RECORDING } }),
			);
		await nextPoll();
		FakeHls.last.loadPlaylist(
			`#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:${new Date().toISOString()}\n#EXTINF:10,\n0.ts\n#EXT-X-ENDLIST`,
		);
		state.readyState = 2;
		state.currentTime = 10;
		state.ended = state.paused = true;
		await vi.advanceTimersByTimeAsync(1000);

		// The recording takes over, paused, and the viewer looks around in it.
		serveChannel(null);
		await nextPoll();
		expect(FakeHls.last.url === RECORDING).toBe(recorded);
		if (recorded) {
			expect(video.paused).toBe(true);
			document.body.dispatchEvent(
				new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
			);
		}

		serveChannel(2);
		await nextPoll();
		expect(video.paused).toBe(false);
	},
);

/** Plays a live feed that goes from `length` seconds ago until now, `behind` seconds behind. */
function playFeed(length: number, behind = 2): void {
	const segments = Array.from({ length: length / 2 }, (_, i) => {
		const date = new Date(Date.now() - (length - 2 * i) * 1000).toISOString();
		return `#EXT-X-PROGRAM-DATE-TIME:${date}\n#EXTINF:2,\n${i}.ts`;
	});
	FakeHls.last.loadPlaylist(["#EXTM3U", ...segments].join("\n"));
	FakeHls.last.liveSyncPosition = length - 2;
	state.readyState = 4;
	state.currentTime = length - behind;
	state.bufferedEnd = length;
}

describe("when the streamer restarts", () => {
	/** Seconds that the seek bar covers. */
	const duration = () =>
		Number(
			player.root.querySelector<HTMLInputElement>(".bdgg-kp__seek-range")?.max,
		);
	const recordings = vi.fn(async (_url: string) =>
		Response.json({ data: { source: RECORDING } }),
	);

	/** Kick names stream `id`, which started `age` seconds ago. The list of videos may be behind. */
	function serveStream(id: number, age: number, listed = id): void {
		const start = new Date(Date.now() - age * 1000)
			.toISOString()
			.slice(0, 19)
			.replace("T", " ");
		setXhrHandler((url) => ({
			status: 200,
			body: new URL(url).pathname.endsWith("/videos")
				? [{ id: listed, is_live: true, video: { uuid: `video-${listed}` } }]
				: {
						playback_url: "https://live.example/a.m3u8",
						livestream: { id, is_live: true, start_time: start },
					},
		}));
	}

	/** The live feed breaks off, and the player loads it again from the same address. */
	async function reconnect(): Promise<void> {
		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeHls.instances).toHaveLength(2);
	}

	/** Watching the old stream, an hour in. */
	async function watchOldStream(): Promise<void> {
		player.destroy();
		FakeHls.instances = [];
		recordings.mockClear();
		vi.stubGlobal("fetch", recordings);
		serveStream(1, 3600);
		await startPlayer();
		playFeed(20);
		await vi.advanceTimersByTimeAsync(250);
		expect(duration()).toBeGreaterThan(3590);
		expect(recordings).toHaveBeenCalledTimes(1);
	}

	beforeEach(watchOldStream);

	it("isn't interrupted again once a retry has found the new stream", async () => {
		serveStream(2, 4, 1);
		await reconnect();
		playFeed(4);
		await vi.advanceTimersByTimeAsync(250);
		expect(duration()).toBeLessThan(10);

		// Its recording is looked up until it's listed.
		serveStream(2, 60);
		await nextPoll();
		await nextPoll();
		expect(FakeHls.instances).toHaveLength(2);
		expect(recordings).toHaveBeenCalledTimes(2);
		expect(recordings.mock.lastCall?.[0]).toContain("video-2");
		expect(video.paused).toBe(false);
	});

	it("isn't interrupted when Kick only later says that it's a new stream", async () => {
		await reconnect();
		playFeed(10);
		serveStream(2, 10);
		await nextPoll();
		await vi.advanceTimersByTimeAsync(250);
		expect(FakeHls.instances).toHaveLength(2);
		expect(duration()).toBeLessThan(80);
		expect(recordings.mock.lastCall?.[0]).toContain("video-2");
	});

	it("moves to the new stream when the old one is still loaded", async () => {
		await vi.advanceTimersByTimeAsync(40_000);
		serveStream(2, 10);
		await nextPoll();
		expect(FakeHls.instances).toHaveLength(2);
	});

	it("keeps the recording when the same stream goes on", async () => {
		await reconnect();
		playFeed(20);
		await nextPoll();
		expect(FakeHls.instances).toHaveLength(2);
		expect(recordings).toHaveBeenCalledTimes(1);
		expect(duration()).toBeGreaterThan(3590);
	});

	it("doesn't give the new stream a recording that was looked up for the old one", async () => {
		player.destroy();
		FakeHls.instances = [];
		let answer: (res: Response) => void = () => {};
		recordings.mockReturnValueOnce(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		serveStream(1, 3600);
		await startPlayer();
		await reconnect();
		playFeed(10);
		serveStream(2, 10, 1);
		await nextPoll();
		answer(Response.json({ data: { source: RECORDING } }));
		await vi.advanceTimersByTimeAsync(0);

		// It still has none, so the player keeps asking.
		recordings.mockClear();
		serveStream(2, 70);
		await nextPoll();
		expect(recordings).toHaveBeenCalledTimes(1);
		expect(recordings.mock.lastCall?.[0]).toContain("video-2");
	});

	it("keeps a paused viewer paused", async () => {
		video.pause();
		serveStream(2, 4, 1);
		await reconnect();
		playFeed(4);
		await nextPoll();
		expect(duration()).toBeLessThan(80);
		expect(FakeHls.instances).toHaveLength(2);
		expect(video.paused).toBe(true);
	});

	it("goes on for a viewer whose background tab the browser had paused", async () => {
		// They only do that to a video that never had its sound on.
		GM_setValue("kick-player:muted", true);
		await watchOldStream();
		const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
		video.pause();
		serveStream(2, 4);
		await reconnect();
		playFeed(4);
		await vi.advanceTimersByTimeAsync(250);
		expect(FakeHls.instances).toHaveLength(2);
		expect(video.paused).toBe(false);
		hidden.mockRestore();
	});

	it.each([
		[0.5, 1],
		[2, 2],
	])("ends slow motion, but not catching up (%s×)", async (chosen, rate) => {
		const speed = () => video.defaultPlaybackRate;
		for (const label of ["Settings", "Speed", `${chosen}×`])
			player.root
				.querySelector<HTMLElement>(`[aria-label="${label}"]`)
				?.click();
		expect(speed()).toBe(chosen);
		serveStream(2, 20);
		await reconnect();
		playFeed(20, 15);
		await vi.advanceTimersByTimeAsync(250);
		expect(duration()).toBeLessThan(30);
		expect(FakeHls.instances).toHaveLength(2);
		expect(speed()).toBe(rate);
		// Without skipping anything.
		expect(video.currentTime).toBe(5);
	});

	it.each([
		["is playing already", true],
		["isn't playing yet", false],
	])(
		"notices when Kick had left the id out until then, and it %s",
		async (_name, playing) => {
			player.destroy();
			FakeHls.instances = [];
			const start_time = "2026-01-01 00:00:00";
			setXhrHandler(() => ({
				status: 200,
				body: {
					playback_url: "https://live.example/a.m3u8",
					livestream: { is_live: true, start_time },
				},
			}));
			await startPlayer();
			playFeed(20);
			await vi.advanceTimersByTimeAsync(20_000);
			if (playing) {
				await reconnect();
				playFeed(10);
			}
			serveStream(2, 10);
			await nextPoll();
			expect(FakeHls.instances).toHaveLength(playing ? 2 : 1);
			if (!playing) {
				await reconnect();
				playFeed(40);
			}
			await vi.advanceTimersByTimeAsync(250);
			expect(FakeHls.instances).toHaveLength(2);
			expect(duration()).toBeGreaterThan(30);
			expect(duration()).toBeLessThan(80);
			expect(recordings.mock.lastCall?.[0]).toContain("video-2");
		},
	);

	it("does nothing once the player was removed", async () => {
		serveStream(2, 4);
		FakeHls.last.fail("networkError", "levelLoadError");
		vi.advanceTimersByTime(0);
		player.destroy();
		await vi.advanceTimersByTimeAsync(120_000);
		expect(FakeHls.instances).toHaveLength(1);
	});
});

describe("Kick's answers", () => {
	/** An answer without the stream's id. */
	const NO_ID = -1;

	function serveId(id: number | null): void {
		serveChannel(id);
		if (id === NO_ID)
			setXhrHandler(() => ({
				status: 200,
				body: {
					playback_url: "https://live.example/a.m3u8",
					livestream: { is_live: true },
				},
			}));
	}

	it.each([
		["that leave out the id once", [1, NO_ID, 1], 1],
		["that have the id only later", [NO_ID, 1, 1], 1],
		["that are out of date after a new stream", [1, 2, 1, 2], 2],
		["that name a stream from before the page was opened", [2, 1, 2], 1],
		["about a stream after a break", [1, null, 2], 2],
		["about a new stream after the id was left out", [NO_ID, 1, NO_ID, 2], 2],
	])("%s", async (_name, ids, loads) => {
		player.destroy();
		FakeHls.instances = [];
		serveId(ids[0] ?? null);
		await startPlayer();
		for (const id of ids.slice(1)) {
			serveId(id);
			await nextPoll();
		}
		expect(FakeHls.instances).toHaveLength(loads);
	});
});

describe("the first lookup", () => {
	let next: KickPlayer;

	beforeEach(() => {
		FakeHls.instances = [];
		next = new KickPlayer("destiny", () => {});
	});

	afterEach(() => {
		next.destroy();
	});

	it("is repeated for a while if Kick can't be reached", async () => {
		setXhrHandler(() => null);
		const started = next.start();
		await vi.advanceTimersByTimeAsync(3000);
		serveChannel(1);
		await vi.advanceTimersByTimeAsync(2000);
		await started;
		expect(FakeHls.instances).toHaveLength(1);
	});

	it("doesn't wait long for a request that gets no answer", async () => {
		setXhrHandler(() => "timeout");
		const started = next.start();
		await vi.advanceTimersByTimeAsync(0);
		serveChannel(1);
		await vi.advanceTimersByTimeAsync(7000);
		await started;
		expect(FakeHls.instances).toHaveLength(1);
	});

	it("gives up when Kick never answers", async () => {
		setXhrHandler(() => "timeout");
		const failed = vi.fn();
		next.start().catch(failed);
		await vi.advanceTimersByTimeAsync(11_000);
		expect(failed).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1000);
		expect(failed).toHaveBeenCalledTimes(1);
	});

	it.each([
		["Kick still can't be reached", () => null, 6],
		["Kick has an error", () => ({ status: 502, body: {} }), 6],
		["Kick refuses", () => ({ status: 403, body: {} }), 1],
		["it's offline", () => ({ status: 200, body: {} }), 1],
	])("gives up when %s", async (_name, answer, requests) => {
		const handler = vi.fn(answer);
		setXhrHandler(handler);
		const failed = vi.fn();
		next.start().catch(failed);
		await vi.advanceTimersByTimeAsync(9000);
		expect(failed).toHaveBeenCalledTimes(requests === 1 ? 1 : 0);
		await vi.advanceTimersByTimeAsync(3000);
		expect(failed).toHaveBeenCalledTimes(1);
		expect(handler).toHaveBeenCalledTimes(requests);
	});

	it.each([0, 1000])(
		"ends quietly when the player is removed after %i ms",
		async (ms) => {
			const handler = vi.fn(() => null);
			setXhrHandler(handler);
			const started = next.start();
			if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
			next.destroy();
			await vi.advanceTimersByTimeAsync(20_000);
			await expect(started).resolves.toBeUndefined();
			expect(handler).toHaveBeenCalledTimes(1);
		},
	);

	it("ends quietly when Kick refuses after the player was removed", async () => {
		setXhrHandler(() => ({ status: 403, body: {} }));
		const started = next.start();
		next.destroy();
		await expect(started).resolves.toBeUndefined();
	});

	it("isn't needed for a channel that was already looked up", async () => {
		setXhrHandler(() => null);
		next.start({
			playbackUrl: "https://live.example/b.m3u8",
			isLive: true,
			livestreamId: 7,
			startTime: null,
		});
		expect(FakeHls.last.url).toBe("https://live.example/b.m3u8");
	});
});
