import { vi } from "vitest";

/** happy-dom leaves these out, and comparing with undefined is always false. */
const READY_STATES = {
	HAVE_NOTHING: 0,
	HAVE_METADATA: 1,
	HAVE_CURRENT_DATA: 2,
	HAVE_FUTURE_DATA: 3,
	HAVE_ENOUGH_DATA: 4,
};

/** A video element whose playback state is set by hand through `state`. */
export function createFakeVideo() {
	Object.assign(HTMLMediaElement, READY_STATES);
	const video = document.createElement("video");
	const state = {
		paused: true,
		ended: false,
		seeking: false,
		readyState: 0,
		currentTime: 0,
		/** A position set before anything had loaded: applied by whichever source loads first. */
		defaultStart: 0,
		bufferedStart: 0,
		bufferedEnd: 0,
		clientHeight: 700,
	};
	const live = (
		key: Exclude<
			keyof typeof state,
			"defaultStart" | "bufferedStart" | "bufferedEnd"
		>,
	) => ({
		configurable: true,
		get: () => state[key],
	});
	Object.defineProperties(video, {
		paused: live("paused"),
		ended: live("ended"),
		seeking: live("seeking"),
		readyState: live("readyState"),
		clientHeight: live("clientHeight"),
		currentTime: {
			configurable: true,
			get: () => state.currentTime,
			set: (value: number) => {
				// Browsers cut it to whole microseconds.
				const time = Math.floor(value * 1e6) / 1e6;
				state.currentTime = time;
				if (state.readyState === 0) state.defaultStart = time;
			},
		},
		buffered: {
			configurable: true,
			get: () => ({
				length: 1,
				start: () => state.bufferedStart,
				end: () => state.bufferedEnd,
			}),
		},
	});
	// Loading another source, or none. There's no pause event.
	video.addEventListener("emptied", () => {
		state.paused = true;
		state.ended = false;
		state.seeking = false;
		video.playbackRate = video.defaultPlaybackRate;
		state.readyState = 0;
		state.currentTime = 0;
		state.bufferedStart = 0;
		state.bufferedEnd = 0;
	});
	video.play = vi.fn(async () => {
		if (!state.paused) return;
		state.paused = false;
		video.dispatchEvent(new Event("play"));
	});
	video.pause = vi.fn(() => {
		if (state.paused) return;
		state.paused = true;
		video.dispatchEvent(new Event("pause"));
	});
	return { video, state };
}

/** Stands in for ResizeObserver: `resizeAll()` reports a resize to every observer. */
export class FakeResizeObserver {
	private static active = new Set<FakeResizeObserver>();
	static resizeAll(): void {
		for (const observer of FakeResizeObserver.active) observer.callback();
	}

	constructor(private readonly callback: () => void) {}

	observe(): void {
		FakeResizeObserver.active.add(this);
	}
	unobserve(): void {}
	disconnect(): void {
		FakeResizeObserver.active.delete(this);
	}
}
