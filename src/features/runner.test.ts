import { beforeEach, describe, expect, it, vi } from "vitest";
import { setFeatureEnabled } from "../lib/settings";
import { resetGmStub } from "../test/gm-stub";
import { startFeatures } from "./runner";
import type { Feature } from "./types";

beforeEach(resetGmStub);

const makeFeature = (overrides: Partial<Feature> = {}) => {
	const cleanup = vi.fn();
	const feature: Feature = {
		id: "test",
		name: "Test",
		contexts: ["chat"],
		defaultEnabled: true,
		init: vi.fn(() => cleanup),
		...overrides,
	};
	return { feature, cleanup };
};

describe("startFeatures", () => {
	it("only starts features for the current context", () => {
		const { feature } = makeFeature();
		startFeatures([feature], "site");
		expect(feature.init).not.toHaveBeenCalled();
	});

	it("starts and stops features when toggled", () => {
		const { feature, cleanup } = makeFeature();
		startFeatures([feature], "chat");
		expect(feature.init).toHaveBeenCalledTimes(1);

		setFeatureEnabled("test", false);
		expect(cleanup).toHaveBeenCalledTimes(1);

		setFeatureEnabled("test", true);
		expect(feature.init).toHaveBeenCalledTimes(2);
	});

	it("respects defaultEnabled: false", () => {
		const { feature } = makeFeature({ defaultEnabled: false });
		startFeatures([feature], "chat");
		expect(feature.init).not.toHaveBeenCalled();
	});
});
