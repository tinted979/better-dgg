import { describe, expect, it } from "vitest";
import { MaxWindow } from "./max-window";

describe("MaxWindow", () => {
	it("tracks the largest value within the window", () => {
		const w = new MaxWindow(1000);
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
		const w = new MaxWindow(1000);
		expect(w.full(0)).toBe(false);
		w.push(0, 1);
		expect(w.full(999)).toBe(false);
		expect(w.full(1000)).toBe(true);
		w.clear();
		expect(w.full(5000)).toBe(false);
		expect(w.max()).toBeNull();
	});
});
