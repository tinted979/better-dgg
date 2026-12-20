import { describe, expect, it } from "vitest";
import { formatDuration, formatRate } from "./format";

describe("formatDuration", () => {
	it("uses m:ss under an hour and h:mm:ss above", () => {
		expect(formatDuration(0)).toBe("0:00");
		expect(formatDuration(65.9)).toBe("1:05");
		expect(formatDuration(3600 * 5 + 61)).toBe("5:01:01");
		expect(formatDuration(-3)).toBe("0:00");
	});
});

describe("formatRate", () => {
	it("calls 1× normal", () => {
		expect(formatRate(1)).toBe("Normal");
		expect(formatRate(1.5)).toBe("1.5×");
	});
});
