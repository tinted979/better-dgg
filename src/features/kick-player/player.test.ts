import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeHls } from "../../test/fake-hls";
import { FakeResizeObserver } from "../../test/fake-video";
import { resetGmStub, setXhrHandler } from "../../test/gm-stub";
import { KickPlayer } from "./player";

vi.mock("hls.js", async () => ({
	default: (await import("../../test/fake-hls")).FakeHls,
}));

let player: KickPlayer;

const message = () =>
	player.root.querySelector<HTMLElement>(".bdgg-kp__message");

function serveChannel(id: number): void {
	setXhrHandler((url) =>
		url.endsWith("/videos")
			? { status: 200, body: [] }
			: {
					status: 200,
					body: {
						playback_url: "https://live.example/a.m3u8",
						livestream: { id, is_live: true },
					},
				},
	);
}

beforeEach(async () => {
	vi.useFakeTimers();
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
	resetGmStub();
	FakeHls.instances = [];
	serveChannel(1);
	player = new KickPlayer("destiny", () => {});
	await player.start();
});

afterEach(() => {
	player.destroy();
	vi.restoreAllMocks();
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
	const video = player.root.querySelector("video");
	const unmute = player.root.querySelector<HTMLElement>(".bdgg-kp__unmute");
	vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
		new DOMException("no sound without a click", "NotAllowedError"),
	);
	serveChannel(2);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(FakeHls.instances).toHaveLength(2);
	expect(video?.muted).toBe(true);
	expect(unmute?.hidden).toBe(false);

	serveChannel(3);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(FakeHls.instances).toHaveLength(3);
	expect(unmute?.hidden).toBe(false);
});
