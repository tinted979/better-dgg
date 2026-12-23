// In-memory stand-in for the `$` module (vite-plugin-monkey GM APIs), aliased in vitest.config.ts.
// Add stubs here as code under test starts using more GM APIs.

type Listener = (
	name: string,
	oldValue: unknown,
	newValue: unknown,
	remote: boolean,
) => void;

const store = new Map<string, unknown>();
const listeners = new Map<number, { key: string; callback: Listener }>();
let nextId = 1;

export const unsafeWindow = window;

export function GM_getValue<T>(key: string, defaultValue?: T): T {
	return (store.has(key) ? store.get(key) : defaultValue) as T;
}

export function GM_setValue(key: string, value: unknown): void {
	const oldValue = store.get(key);
	store.set(key, value);
	for (const { key: k, callback } of listeners.values()) {
		if (k === key) callback(key, oldValue, value, false);
	}
}

export function GM_addValueChangeListener(
	key: string,
	callback: Listener,
): number {
	const id = nextId++;
	listeners.set(id, { key, callback });
	return id;
}

export function GM_removeValueChangeListener(id: number): void {
	listeners.delete(id);
}

export function GM_addStyle(css: string): HTMLStyleElement {
	const style = document.createElement("style");
	style.textContent = css;
	document.head.append(style);
	return style;
}

export function GM_registerMenuCommand(): number {
	return nextId++;
}

export function GM_unregisterMenuCommand(): void {}

interface XhrDetails {
	url: string;
	timeout?: number;
	onload?: (res: { status: number; responseText: string }) => void;
	onerror?: () => void;
	ontimeout?: () => void;
}
type XhrHandler = (
	url: string,
) => { status: number; body: unknown } | "timeout" | null;
let xhrHandler: XhrHandler = () => null;

/**
 * Answers GM_xmlhttpRequest calls, with text or JSON. Return null to simulate a network error, or
 * "timeout" for a request that never gets an answer.
 */
export function setXhrHandler(handler: XhrHandler): void {
	xhrHandler = handler;
}

export function GM_xmlhttpRequest(details: XhrDetails): void {
	queueMicrotask(() => {
		const res = xhrHandler(details.url);
		if (res === "timeout")
			setTimeout(() => details.ontimeout?.(), details.timeout);
		else if (!res) details.onerror?.();
		else
			details.onload?.({
				status: res.status,
				responseText:
					typeof res.body === "string" ? res.body : JSON.stringify(res.body),
			});
	});
}

/** Clears stored values and listeners; call in `beforeEach`. */
export function resetGmStub(): void {
	store.clear();
	listeners.clear();
	xhrHandler = () => null;
}
