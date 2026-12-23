import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeHls } from "../../test/fake-hls";
import { createFakeVideo, FakeResizeObserver } from "../../test/fake-video";
import { resetGmStub, setXhrHandler } from "../../test/gm-stub";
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

const nextPoll = () => vi.advanceTimersByTimeAsync(60_000);

beforeEach(async () => {
	vi.useFakeTimers();
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
	resetGmStub();
	FakeHls.instances = [];
	serveChannel(1);
	player = new KickPlayer("destiny", () => {});
	video = player.root.querySelector("video") as HTMLVideoElement;
	({ state } = createFakeVideo(video));
	await player.start();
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
