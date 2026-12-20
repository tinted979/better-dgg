import { afterEach, describe, expect, it, vi } from "vitest";
import { ServerClock } from "./clock";

const playlist = (...stamps: number[]) =>
	[
		"#EXTM3U",
		...stamps.map(
			(s) =>
				`#EXT-X-DATERANGE:ID="playlist-creation-${Math.floor(s)}",CLASS="timestamp",X-SERVER-TIME="${s.toFixed(2)}"`,
		),
	].join("\n");

afterEach(() => vi.useRealTimers());

describe("ServerClock", () => {
	it("uses the local time until synced", () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const clock = new ServerClock();
		expect(clock.synced).toBe(false);
		expect(clock.now()).toBe(1_000_000);
	});

	it("puts a new stamp halfway through the request that created it", () => {
		vi.useFakeTimers({ now: 10_000 });
		const clock = new ServerClock();
		// Local clock 2s ahead: stamped at server 7.9s while we waited between 9.8s and 10s.
		clock.observe(playlist(7.9), 9_800, 10_000);
		expect(clock.synced).toBe(true);
		expect(clock.now()).toBe(10_000 - 2_000);
	});

	it("ignores repeated stamps, which later reloads carry", () => {
		vi.useFakeTimers({ now: 20_000 });
		const clock = new ServerClock();
		clock.observe(playlist(8), 9_900, 10_100);
		// Same stamp 10s later: sampling it would drift the clock by 10s.
		clock.observe(playlist(8), 19_900, 20_100);
		expect(clock.now()).toBe(20_000 - 2_000);
	});

	it("reads the newest of several stamps", () => {
		vi.useFakeTimers({ now: 0 });
		const clock = new ServerClock();
		clock.observe(playlist(5, 9, 7), 10_000, 10_000);
		expect(clock.now()).toBe(-1_000);
	});
});
