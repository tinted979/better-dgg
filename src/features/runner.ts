import type { PageContext } from "../context";
import { log } from "../lib/log";
import { isFeatureEnabled, onFeatureToggle } from "../lib/settings";
import type { Feature } from "./types";

export function startFeatures(features: Feature[], context: PageContext): void {
	for (const feature of features) {
		if (!feature.contexts.includes(context)) continue;

		let running = false;
		let cleanup: (() => void) | undefined;

		const start = () => {
			if (running) return;
			running = true;
			try {
				cleanup = feature.init();
				log.debug(`started ${feature.id} (${context})`);
			} catch (err) {
				log.error(`failed to start ${feature.id}`, err);
			}
		};

		const stop = () => {
			if (!running) return;
			running = false;
			try {
				cleanup?.();
			} catch (err) {
				log.error(`failed to stop ${feature.id}`, err);
			}
			cleanup = undefined;
		};

		if (isFeatureEnabled(feature.id, feature.defaultEnabled)) start();
		onFeatureToggle(feature.id, feature.defaultEnabled, (enabled) =>
			enabled ? start() : stop(),
		);
	}
}
