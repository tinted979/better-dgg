import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeHls } from "../../test/fake-hls";
import { createFakeVideo, FakeResizeObserver } from "../../test/fake-video";
import { resetGmStub } from "../../test/gm-stub";
import { Controls } from "./controls";
import { KickEngine } from "./engine";

vi.mock("hls.js", async () => ({
	default: (await import("../../test/fake-hls")).FakeHls,
}));

const IDLE = "bdgg-kp--idle";

let controls: Controls;
let engine: KickEngine;
let video: HTMLVideoElement;
let state: ReturnType<typeof createFakeVideo>["state"];

function find(selector: string): HTMLElement {
	const el = controls.root.querySelector<HTMLElement>(selector);
	if (!el) throw new Error(`${selector} not found`);
	return el;
}

/** The events of a real mouse click. */
function click(el: HTMLElement): void {
	for (const type of ["pointerdown", "pointerup", "click"])
		el.dispatchEvent(new Event(type, { bubbles: true }));
}

const isIdle = () => controls.root.classList.contains(IDLE);

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	resetGmStub();
	FakeHls.instances = [];
	({ video, state } = createFakeVideo());
	controls = new Controls(video, { onFallback: () => {} });
	document.body.append(controls.root);
	engine = new KickEngine({
		video,
		liveUrl: "https://live.example/a.m3u8",
		startTime: null,
		quality: "auto",
		refreshLiveUrl: async () => null,
		onChange: () => controls.render(),
	});
	controls.setEngine(engine);
	engine.start();
	state.readyState = 4;
});

afterEach(() => {
	engine.destroy();
	controls.destroy();
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("settings menu", () => {
	it("closes when the video is clicked, without pausing it", () => {
		click(find('[aria-label="Settings"]'));
		expect(find(".bdgg-kp__menu").hidden).toBe(false);

		click(find(".bdgg-kp__surface"));
		expect(find(".bdgg-kp__menu").hidden).toBe(true);
		expect(video.paused).toBe(false);

		click(find(".bdgg-kp__surface"));
		expect(video.paused).toBe(true);
	});

	it("closes when something else on the page is clicked", () => {
		click(find('[aria-label="Settings"]'));
		click(document.body);
		expect(find(".bdgg-kp__menu").hidden).toBe(true);
	});
});

describe("auto-hide", () => {
	it("hides controls the viewer never touched", () => {
		vi.advanceTimersByTime(2500);
		expect(isIdle()).toBe(false);
		vi.advanceTimersByTime(1000);
		expect(isIdle()).toBe(true);
	});

	it("shows them again on mouse movement, then hides them", () => {
		vi.advanceTimersByTime(4000);
		controls.root.dispatchEvent(new Event("mousemove"));
		expect(isIdle()).toBe(false);
		vi.advanceTimersByTime(3500);
		expect(isIdle()).toBe(true);
	});

	it("keeps them up while paused and hides them after resuming", () => {
		video.pause();
		vi.advanceTimersByTime(10_000);
		expect(isIdle()).toBe(false);
		engine.play();
		vi.advanceTimersByTime(3500);
		expect(isIdle()).toBe(true);
	});
});

describe("seek bar", () => {
	const seekBar = () => find(".bdgg-kp__seek-range") as HTMLInputElement;
	const liveText = () => find(".bdgg-kp__live").textContent;

	/** The last `seconds` of the stream. */
	function playlist(seconds: number): string {
		const segments = Array.from({ length: seconds / 10 }, (_, i) => {
			const date = new Date(Date.now() - seconds * 1000 + i * 10_000);
			return `#EXT-X-PROGRAM-DATE-TIME:${date.toISOString()}\n#EXTINF:10,\n${i}.ts`;
		});
		return ["#EXTM3U", ...segments].join("\n");
	}

	it("stays where the viewer put it while that loads", () => {
		engine.setRecording("https://rec.example/master.m3u8");
		FakeHls.last.loadPlaylist(playlist(30));
		state.currentTime = 28;
		engine.seekBy(-600);
		FakeHls.last.loadPlaylist(playlist(3600));
		state.readyState = 1;
		controls.render();
		expect(seekBar().max).toBe("3600");

		seekBar().value = "1800";
		seekBar().dispatchEvent(new Event("change"));
		controls.render();
		expect(seekBar().value).toBe("1800");
		expect(liveText()).toContain("30:00");
	});
});

describe("errors", () => {
	it("shows the engine's error until playback is restarted", async () => {
		const message = find(".bdgg-kp__message");
		expect(message.hidden).toBe(true);

		FakeHls.last.fail("networkError", "levelLoadError");
		await vi.advanceTimersByTimeAsync(100);
		expect(message.hidden).toBe(false);
		expect(message.textContent).toContain("Playback failed");
		expect(find(".bdgg-kp__spinner").hidden).toBe(true);

		click(find(".bdgg-kp__live"));
		expect(message.hidden).toBe(true);
	});
});
