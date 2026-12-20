import { observeElements, waitForElement } from "./dom";

// Chat DOM, as rendered by https://github.com/destinygg/chat-gui (see assets/chat/js/messages/*.js).
export const CHAT = {
	outputFrame: "#chat-output-frame",
	lines: ".chat-lines",
	userMessage: ".msg-chat.msg-user",
	username: ".user",
	text: ".text",
	input: "#chat-input-control",
} as const;

/**
 * Calls `callback` for every user chat message element (existing and new) in all chat windows.
 * The username is in the element's `data-username` attribute.
 */
export function onUserMessage(callback: (el: HTMLElement) => void): () => void {
	const controller = new AbortController();
	let stop = () => {};

	waitForElement(CHAT.outputFrame, { signal: controller.signal })
		.then((frame) => {
			stop = observeElements<HTMLElement>(frame, CHAT.userMessage, callback);
		})
		.catch(() => {});

	return () => {
		controller.abort();
		stop();
	};
}
