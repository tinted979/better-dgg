import {
	GM_info,
	GM_openInTab,
	GM_registerMenuCommand,
	GM_unregisterMenuCommand,
} from "$";
import type { Feature } from "./features/types";
import {
	isFeatureEnabled,
	onFeatureToggle,
	setFeatureEnabled,
} from "./lib/settings";

/** Tampermonkey menu: one toggle per feature, plus "Configure…" entries. Register from one frame only. */
export function registerMenu(features: Feature[]): void {
	let ids: (string | number)[] = [];

	const render = () => {
		for (const id of ids) GM_unregisterMenuCommand(id);
		ids = [];

		for (const feature of features) {
			const enabled = isFeatureEnabled(feature.id, feature.defaultEnabled);
			ids.push(
				GM_registerMenuCommand(`${enabled ? "✅" : "⬜"} ${feature.name}`, () =>
					setFeatureEnabled(feature.id, !enabled),
				),
			);
			if (feature.configure && enabled) {
				ids.push(
					GM_registerMenuCommand(
						`⚙️ Configure ${feature.name}…`,
						feature.configure,
					),
				);
			}
		}

		// Opening the .user.js makes Tampermonkey show its install/update page. Dev builds have no URL.
		const { downloadURL, version } = GM_info.script;
		if (downloadURL) {
			ids.push(
				GM_registerMenuCommand(`🔄 Check for updates (v${version})`, () =>
					GM_openInTab(downloadURL, { active: true }),
				),
			);
		}
	};

	render();
	for (const feature of features) {
		onFeatureToggle(feature.id, feature.defaultEnabled, render);
	}
}
