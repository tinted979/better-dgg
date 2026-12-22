import { vi } from "vitest";

/** A video element whose playback state is set by hand through `state`. */
export function createFakeVideo() {
	const video = document.createElement("video");
	const state = {
		paused: true,
		seeking: false,
		readyState: 0,
		currentTime: 0,
		bufferedEnd: 0,
		clientHeight: 700,
	};
	const live = (key: Exclude<keyof typeof state, "bufferedEnd">) => ({
		configurable: true,
		get: () => state[key],
	});
	Object.defineProperties(video, {
		paused: live("paused"),
		seeking: live("seeking"),
		readyState: live("readyState"),
		clientHeight: live("clientHeight"),
		currentTime: {
			configurable: true,
			get: () => state.currentTime,
			set: (time: number) => {
				state.currentTime = time;
			},
		},
		buffered: {
			configurable: true,
			get: () => ({ length: 1, start: () => 0, end: () => state.bufferedEnd }),
		},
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
