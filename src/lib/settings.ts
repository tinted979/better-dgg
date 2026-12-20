import {
	GM_addValueChangeListener,
	GM_getValue,
	GM_removeValueChangeListener,
	GM_setValue,
} from "$";

export function getSetting<T>(key: string, defaultValue: T): T {
	return GM_getValue<T>(key, defaultValue);
}

export function setSetting<T>(key: string, value: T): void {
	GM_setValue(key, value);
}

/** Fires for changes made in this frame and in other frames/tabs. Returns an unsubscribe function. */
export function onSettingChange<T>(
	key: string,
	callback: (value: T | undefined) => void,
): () => void {
	const id = GM_addValueChangeListener<T>(key, (_name, _oldValue, newValue) =>
		callback(newValue),
	);
	return () => GM_removeValueChangeListener(id);
}

const featureKey = (id: string) => `feature:${id}:enabled`;

export function isFeatureEnabled(id: string, defaultEnabled: boolean): boolean {
	return getSetting(featureKey(id), defaultEnabled);
}

export function setFeatureEnabled(id: string, enabled: boolean): void {
	setSetting(featureKey(id), enabled);
}

export function onFeatureToggle(
	id: string,
	defaultEnabled: boolean,
	callback: (enabled: boolean) => void,
) {
	return onSettingChange<boolean>(featureKey(id), (value) =>
		callback(value ?? defaultEnabled),
	);
}
