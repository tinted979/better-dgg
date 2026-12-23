import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeHls } from "../../test/fake-hls";
import { FakeResizeObserver } from "../../test/fake-video";
import { resetGmStub, setXhrHandler } from "../../test/gm-stub";
import { kickPlayer } from ".";

vi.mock("hls.js", async () => ({
	default: (await import("../../test/fake-hls")).FakeHls,
}));

let embed: HTMLElement;
let iframe: HTMLIFrameElement;
let requests: number;
let cleanup: (() => void) | undefined;

const player = () => embed.querySelector(".bdgg-kp");

/** What Kick says about the channel from now on. */
function serve(status: number, isLive = false): void {
	setXhrHandler((url) => {
		if (new URL(url).pathname.endsWith("/videos"))
			return { status: 200, body: [] };
		requests++;
		return {
			status,
			body: {
				playback_url: "https://live.example/a.m3u8",
				livestream: isLive ? { id: 1, is_live: true } : null,
			},
		};
	});
}

async function start(): Promise<void> {
	cleanup = kickPlayer.init() || undefined;
	await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	vi.spyOn(console, "warn").mockImplementation(() => {});
	resetGmStub();
	FakeHls.instances = [];
	requests = 0;
	history.replaceState(null, "", "/bigscreen");
	iframe = document.createElement("iframe");
	iframe.className = "embed-frame";
	iframe.src = "https://player.kick.com/destiny?autoplay=true";
	// Keeps happy-dom from trying to load the address, which logs an error.
	iframe.srcdoc = "";
	document.body.innerHTML = `<div id="embed"></div>`;
	embed = document.getElementById("embed") as HTMLElement;
	embed.append(iframe);
});

afterEach(() => {
	cleanup?.();
	document.body.innerHTML = "";
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("plays a live channel, and puts everything back when turned off", async () => {
	const styles = document.querySelectorAll("style").length;
	serve(200, true);
	await start();
	expect(player()).not.toBeNull();
	expect(FakeHls.instances).toHaveLength(1);
	cleanup?.();
	expect(player()).toBeNull();
	expect(iframe.parentNode).toBe(embed);
	expect(document.querySelectorAll("style")).toHaveLength(styles);
});

it("takes over from Kick's player once the channel is live", async () => {
	serve(200);
	await start();
	expect(player()).toBeNull();
	expect(iframe.parentNode).toBe(embed);
	expect(requests).toBe(1);

	serve(200, true);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(player()).not.toBeNull();
	expect(iframe.parentNode).toBeNull();
	expect(FakeHls.instances).toHaveLength(1);
	// The answer that said it's live is the one that's played.
	expect(requests).toBe(2);
});

it("takes over after a failed lookup too", async () => {
	serve(403);
	await start();
	expect(iframe.parentNode).toBe(embed);
	serve(200, true);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(player()).not.toBeNull();
});

it("doesn't keep asking for a channel that doesn't exist", async () => {
	serve(404);
	await start();
	expect(iframe.parentNode).toBe(embed);
	await vi.advanceTimersByTimeAsync(300_000);
	expect(requests).toBe(1);
});

it("keeps Kick's player once the viewer has chosen it", async () => {
	serve(200, true);
	await start();
	player()?.querySelector<HTMLElement>(".bdgg-kp__fallback")?.click();
	expect(player()).toBeNull();
	await vi.advanceTimersByTimeAsync(300_000);
	expect(iframe.parentNode).toBe(embed);
	expect(requests).toBe(1);
});

it("leaves Kick's player alone when the browser can't play HLS", async () => {
	vi.spyOn(FakeHls, "isSupported").mockReturnValue(false);
	serve(200, true);
	await start();
	expect(cleanup).toBeUndefined();
	expect(iframe.parentNode).toBe(embed);
	expect(requests).toBe(0);
});
