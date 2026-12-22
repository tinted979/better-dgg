import { describe, expect, it } from "vitest";
import { MaxWindow } from "./max-window";

describe("MaxWindow", () => {
	it("tracks the largest value within the window", () => {
		const w = new MaxWindow(1000, 1000);
		expect(w.max()).toBeNull();
		w.push(0, 1);
		w.push(100, 3);
		w.push(200, 2);
		expect(w.max()).toBe(3);
		w.push(1100, 1.5);
		expect(w.max()).toBe(2);
		w.push(1200, 0.5);
		expect(w.max()).toBe(1.5);
	});

	it("is full only once it has covered the whole window", () => {
		const w = new MaxWindow(1000, 1000);
		expect(w.full(0)).toBe(false);
		w.push(0, 1);
		expect(w.full(999)).toBe(false);
		expect(w.full(1000)).toBe(true);
		w.clear();
		expect(w.full(5000)).toBe(false);
		expect(w.max()).toBeNull();
	});

	it("starts over after a gap, which could have hidden the maximum", () => {
		const w = new MaxWindow(1000, 300);
		for (let t = 0; t <= 1000; t += 250) w.push(t, 3);
		expect(w.full(1000)).toBe(true);
		w.push(60_000, 0.4);
		expect(w.full(60_000)).toBe(false);
		expect(w.max()).toBe(0.4);
	});
});
