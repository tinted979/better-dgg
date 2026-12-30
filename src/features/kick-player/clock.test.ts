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

	it("isn't behind the end of a segment that's already listed", () => {
		vi.useFakeTimers({ now: 20_000 });
		const clock = new ServerClock();
		const at = (seconds: number) =>
			`\n#EXT-X-PROGRAM-DATE-TIME:${new Date(seconds * 1000).toISOString()}\n#EXTINF:2,\na.ts`;
		// The answer to the request at 8s was lost, so its stamp only arrives 10s later.
		clock.observe(playlist(8) + at(15.5), 18_000, 18_000);
		expect(clock.now()).toBe(19_500);
		// Each reload can bring it closer, but not further away.
		clock.observe(playlist(8) + at(17.8), 20_000, 20_000);
		expect(clock.now()).toBe(19_800);
		clock.observe(playlist(8) + at(15.8), 20_000, 20_000);
		expect(clock.now()).toBe(19_800);
		// A new stamp settles it.
		clock.observe(playlist(20) + at(17.8), 20_000, 20_000);
		expect(clock.now()).toBe(20_000);
	});

	it("isn't set by segments alone", () => {
		const clock = new ServerClock();
		const date = "#EXT-X-PROGRAM-DATE-TIME:1970-01-01T00:00:20.000Z";
		clock.observe(`#EXTM3U\n${date}\n#EXTINF:2,\na.ts`, 0, 0);
		expect(clock.synced).toBe(false);
	});

	it("allows for a slow answer", () => {
		vi.useFakeTimers({ now: 20_000 });
		const clock = new ServerClock();
		const date = "#EXT-X-PROGRAM-DATE-TIME:1970-01-01T00:00:17.500Z";
		// The segment had ended by the time the answer came, not when it was asked for.
		const text = `${playlist(8)}\n${date}\n#EXTINF:2,\na.ts`;
		clock.observe(text, 16_000, 20_000);
		expect(clock.now()).toBe(19_500);
	});

	it("isn't set back by the stamp of a request whose answer was lost", () => {
		vi.useFakeTimers({ now: 60_000 });
		const clock = new ServerClock();
		clock.observe(playlist(10), 9_900, 10_100);
		// Made at 45s, but only a retry 15s later brings it.
		clock.observe(playlist(45), 60_000, 60_000);
		expect(clock.now()).toBe(59_900);
	});

	it("isn't thrown off when the local time is changed", () => {
		vi.useFakeTimers({ now: 60_000 });
		const clock = new ServerClock();
		clock.observe(playlist(60), 60_000, 60_000);
		vi.setSystemTime(80_000);
		clock.observe(playlist(60.5), 80_500, 80_500);
		expect(clock.now()).toBe(60_000);
		// Still not set back by an old stamp after that.
		vi.advanceTimersByTime(20_000);
		clock.observe(playlist(70), 100_000, 100_000);
		expect(clock.now()).toBe(80_000);
	});

	it("reads the newest of several stamps", () => {
		vi.useFakeTimers({ now: 0 });
		const clock = new ServerClock();
		clock.observe(playlist(5, 9, 7), 10_000, 10_000);
		expect(clock.now()).toBe(-1_000);
	});
});
