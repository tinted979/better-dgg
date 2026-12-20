import { unsafeWindow } from "$";

export type PageContext = "chat" | "site";

export function getContext(pathname = location.pathname): PageContext {
	return pathname.startsWith("/embed/chat") ? "chat" : "site";
}

// Compare page windows: the sandboxed `window` is a proxy, so `window.top === window` is unreliable.
export function isTopFrame(): boolean {
	return unsafeWindow.top === unsafeWindow.self;
}
