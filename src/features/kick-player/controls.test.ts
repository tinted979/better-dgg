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
const MOUSE = { bubbles: true, pointerType: "mouse", pressure: 0.5 };
const TOUCH = { bubbles: true, pointerType: "touch" };

let controls: Controls;
let engine: KickEngine;
let video: HTMLVideoElement;
let state: ReturnType<typeof createFakeVideo>["state"];

function find(selector: string): HTMLElement {
	const el = controls.root.querySelector<HTMLElement>(selector);
	if (!el) throw new Error(`${selector} not found`);
	return el;
}

/** The events of a real mouse click, which also focuses a control. */
function click(el: HTMLElement): void {
	el.dispatchEvent(new PointerEvent("pointerdown", MOUSE));
	if (el.matches("button, input")) el.focus();
	el.dispatchEvent(new PointerEvent("pointerup", MOUSE));
	el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
}

/** What's really hit there: hidden controls let everything through to the video (see style.css). */
const hit = (el: HTMLElement) =>
	isIdle() && find(".bdgg-kp__bar").contains(el)
		? find(".bdgg-kp__surface")
		: el;

/** The events of a real tap: those of the finger, then those of a mouse that stays there. */
function tap(el: HTMLElement): void {
	const bar = find(".bdgg-kp__bar");
	const finger = hit(el);
	const overBar = bar.contains(finger);
	if (overBar)
		bar.dispatchEvent(
			new PointerEvent("pointerenter", { pointerType: "touch" }),
		);
	for (const type of ["pointerdown", "pointermove", "pointerup"])
		finger.dispatchEvent(new PointerEvent(type, TOUCH));
	if (overBar)
		bar.dispatchEvent(
			new PointerEvent("pointerleave", { pointerType: "touch" }),
		);
	hit(el).dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
	if (bar.contains(hit(el))) bar.dispatchEvent(new MouseEvent("mouseenter"));
	hit(el).dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
}

/** Presses a key where the focus is. Browsers click a focused button with Space. */
function press(key: string): void {
	const target = document.activeElement ?? document.body;
	const event = new KeyboardEvent("keydown", {
		key,
		bubbles: true,
		cancelable: true,
	});
	target.dispatchEvent(event);
	if (
		target instanceof HTMLButtonElement &&
		key === " " &&
		!event.defaultPrevented
	)
		target.click();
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

	it("keeps them up while the mouse is on them, then hides them", () => {
		const bar = find(".bdgg-kp__bar");
		bar.dispatchEvent(new PointerEvent("pointermove", MOUSE));
		vi.advanceTimersByTime(10_000);
		expect(isIdle()).toBe(false);
		// Entering fullscreen moves the bar away from it, for example.
		bar.dispatchEvent(new PointerEvent("pointerleave", MOUSE));
		vi.advanceTimersByTime(2500);
		expect(isIdle()).toBe(false);
		vi.advanceTimersByTime(1000);
		expect(isIdle()).toBe(true);
	});

	it("shows them again on mouse movement, then hides them", () => {
		vi.advanceTimersByTime(4000);
		controls.root.dispatchEvent(new PointerEvent("pointermove", MOUSE));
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

describe("touch", () => {
	const mute = () => find('[aria-label^="Mute"], [aria-label^="Unmute (m)"]');

	it("brings the controls back without pausing", () => {
		vi.advanceTimersByTime(4000);
		expect(isIdle()).toBe(true);
		tap(find(".bdgg-kp__surface"));
		expect(isIdle()).toBe(false);
		expect(video.paused).toBe(false);
		// The second tap of a double tap.
		tap(find(".bdgg-kp__surface"));
		expect(video.paused).toBe(false);
	});

	it("doesn't use a control that was still hidden", () => {
		vi.advanceTimersByTime(4000);
		tap(mute());
		expect(isIdle()).toBe(false);
		expect(video.muted).toBe(false);
		tap(mute());
		expect(video.muted).toBe(true);
	});

	it("keeps the controls up while a finger is on them", () => {
		mute().dispatchEvent(new PointerEvent("pointerdown", TOUCH));
		vi.advanceTimersByTime(4000);
		expect(isIdle()).toBe(false);
	});

	it("hides the controls again after one was used", () => {
		vi.advanceTimersByTime(2500);
		tap(mute());
		vi.advanceTimersByTime(2500);
		expect(isIdle()).toBe(false);
		vi.advanceTimersByTime(1000);
		expect(isIdle()).toBe(true);
		tap(find(".bdgg-kp__surface"));
		tap(mute());
		vi.advanceTimersByTime(3500);
		expect(isIdle()).toBe(true);
	});

	it("hides them although the mouse was left on them", () => {
		const bar = find(".bdgg-kp__bar");
		bar.dispatchEvent(new PointerEvent("pointermove", MOUSE));
		vi.advanceTimersByTime(4000);
		expect(isIdle()).toBe(false);
		tap(find(".bdgg-kp__surface"));
		vi.advanceTimersByTime(3500);
		expect(isIdle()).toBe(true);
		// Firefox also tells when the bar comes and goes under a mouse that doesn't move.
		const { pointerType } = MOUSE;
		bar.dispatchEvent(new PointerEvent("pointerleave", { pointerType }));
		expect(isIdle()).toBe(true);
		tap(find(".bdgg-kp__surface"));
		bar.dispatchEvent(new PointerEvent("pointerenter", { pointerType }));
		vi.advanceTimersByTime(3500);
		expect(isIdle()).toBe(true);

		// The mouse moves again, without having left.
		bar.dispatchEvent(new PointerEvent("pointermove", MOUSE));
		vi.advanceTimersByTime(4000);
		expect(isIdle()).toBe(false);
	});

	it("still pauses with the button, and with a mouse", () => {
		tap(find('[aria-label^="Pause"]'));
		expect(video.paused).toBe(true);
		// Starting it with a tap on the video is fine: the controls are up while it's paused.
		tap(find(".bdgg-kp__surface"));
		expect(video.paused).toBe(false);
		click(find(".bdgg-kp__surface"));
		expect(video.paused).toBe(true);
	});

	it("closes the settings menu with a tap on the video", () => {
		tap(find('[aria-label="Settings"]'));
		expect(find(".bdgg-kp__menu").hidden).toBe(false);
		vi.advanceTimersByTime(2500);
		tap(find(".bdgg-kp__surface"));
		expect(find(".bdgg-kp__menu").hidden).toBe(true);
		vi.advanceTimersByTime(1000);
		expect(isIdle()).toBe(false);
	});
});

describe("keyboard", () => {
	const mute = () => find('[aria-label^="Mute"]');

	it("pauses with Space after a button was clicked", () => {
		click(mute());
		press(" ");
		expect(video.muted).toBe(true);
		expect(video.paused).toBe(true);
	});

	it("leaves the focus where the keyboard put it", () => {
		// Pressed there, but released elsewhere.
		const surface = find(".bdgg-kp__surface");
		surface.dispatchEvent(new PointerEvent("pointerdown", MOUSE));
		const button = mute();
		button.focus();
		press(" ");
		expect(video.muted).toBe(true);
		expect(video.paused).toBe(false);
		expect(document.activeElement).toBe(button);
	});

	it("leaves the focus where a screen reader put it", () => {
		// Chromium's events for that. Firefox leaves out those of the pointer.
		const none = { ...MOUSE, pressure: 0 };
		for (const target of [mute(), find(".bdgg-kp__volume")]) {
			target.focus();
			target.dispatchEvent(new PointerEvent("pointerdown", none));
			target.dispatchEvent(new PointerEvent("pointerup", none));
			target.dispatchEvent(
				new MouseEvent("click", { bubbles: true, detail: 1 }),
			);
			vi.advanceTimersByTime(0);
			expect(document.activeElement).toBe(target);
		}
	});

	it.each([
		["a click in the player", () => click(find(".bdgg-kp__surface"))],
		["a click elsewhere", () => click(document.body)],
		[
			"a drag that ended elsewhere",
			() => {
				find(".bdgg-kp__volume").dispatchEvent(
					new PointerEvent("pointerdown", MOUSE),
				);
				find(".bdgg-kp__volume").dispatchEvent(
					new PointerEvent("pointerup", MOUSE),
				);
				vi.advanceTimersByTime(0);
			},
		],
	])("leaves it there in Firefox too, after %s", (_name, press) => {
		press();
		const button = mute();
		button.focus();
		// No pointer events.
		button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
		expect(document.activeElement).toBe(button);
	});

	it("gets it back from a slider that was tapped", () => {
		const slider = find(".bdgg-kp__volume");
		slider.dispatchEvent(new PointerEvent("pointerdown", TOUCH));
		slider.dispatchEvent(new PointerEvent("pointerup", TOUCH));
		vi.advanceTimersByTime(50);
		slider.focus();
		slider.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
		expect(document.activeElement).toBe(controls.root);
	});

	it("moves into the settings menu, and out again after a choice", () => {
		const focused = () => document.activeElement?.getAttribute("aria-label");
		click(find('[aria-label="Settings"]'));
		expect(focused()).toBe("Quality");
		click(find('.bdgg-kp__menu [aria-label="Speed"]'));
		expect(focused()).toBe("Back");
		click(find('.bdgg-kp__menu [aria-label="Normal"]'));
		expect(document.activeElement).toBe(controls.root);
	});

	it.each([".bdgg-kp__volume", ".bdgg-kp__seek-range"])(
		"works again after dragging %s, wherever that ends",
		(selector) => {
			const slider = find(selector) as HTMLInputElement;
			slider.disabled = false;
			slider.dispatchEvent(new PointerEvent("pointerdown", MOUSE));
			slider.focus();
			// Released outside the player, so there's no click in it.
			slider.dispatchEvent(new PointerEvent("pointerup", MOUSE));
			expect(document.activeElement).toBe(slider);
			vi.advanceTimersByTime(0);
			expect(document.activeElement).toBe(controls.root);
		},
	);
});

describe("volume before the viewer has clicked anything", () => {
	const volume = () => find(".bdgg-kp__volume") as HTMLInputElement;
	const scroll = (deltaY: number) =>
		volume().dispatchEvent(
			new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }),
		);
	const setActive = (hasBeenActive: boolean) =>
		Object.defineProperty(navigator, "userActivation", {
			configurable: true,
			value: { hasBeenActive },
		});

	beforeEach(() => {
		video.volume = 0.5;
		video.muted = true;
		engine.autoMuted = true;
		controls.render();
		setActive(false);
	});

	afterEach(() => {
		Reflect.deleteProperty(navigator, "userActivation");
	});

	it.each([
		["scrolling up", () => scroll(-100)],
		["scrolling down", () => scroll(100)],
		[
			"dragging with a finger",
			() => {
				volume().value = "30";
				volume().dispatchEvent(new Event("input"));
			},
		],
	])("ignores %s, which would pause the video", (_name, change) => {
		change();
		expect(video.muted).toBe(true);
		expect(video.volume).toBe(0.5);
		expect(find(".bdgg-kp__unmute").hidden).toBe(false);
	});

	it("doesn't scroll the page", () => {
		expect(scroll(-100)).toBe(false);
	});

	it("can be scrolled after a click, or if the video has sound", () => {
		setActive(true);
		scroll(-100);
		expect(video.muted).toBe(false);
		setActive(false);
		scroll(-100);
		expect(video.volume).toBeCloseTo(0.1);
	});

	it("can be turned off and on again where the browser allows sound anyway", () => {
		video.muted = false;
		video.volume = 0.05;
		scroll(100);
		expect(video.muted).toBe(true);
		scroll(-100);
		expect(video.muted).toBe(false);
	});

	it("doesn't take a paused video for one that may have sound", () => {
		video.pause();
		video.muted = false;
		video.volume = 0.05;
		scroll(100);
		expect(video.muted).toBe(true);
		engine.play();
		scroll(-100);
		expect(video.muted).toBe(true);
	});

	it("can be scrolled in browsers that don't say whether there was one", () => {
		Reflect.deleteProperty(navigator, "userActivation");
		scroll(-100);
		expect(video.muted).toBe(false);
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
