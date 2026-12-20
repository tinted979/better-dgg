const PREFIX = "[better-dgg]";

/** Debug logs show in dev builds, or anywhere after `localStorage.setItem("bdgg-debug", "1")`. */
function debugEnabled(): boolean {
	if (import.meta.env.DEV) return true;
	try {
		return localStorage.getItem("bdgg-debug") === "1";
	} catch {
		return false;
	}
}

export const log = {
	debug: (...args: unknown[]) => {
		// console.log rather than console.debug: browsers hide the debug level by default.
		if (debugEnabled()) console.log(PREFIX, ...args);
	},
	info: (...args: unknown[]) => console.info(PREFIX, ...args),
	warn: (...args: unknown[]) => console.warn(PREFIX, ...args),
	error: (...args: unknown[]) => console.error(PREFIX, ...args),
};
