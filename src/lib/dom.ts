/** Resolves with the first element matching `selector`, waiting for it to be added if necessary. */
export function waitForElement<T extends Element = Element>(
	selector: string,
	{ root = document, signal }: { root?: ParentNode; signal?: AbortSignal } = {},
): Promise<T> {
	return new Promise((resolve, reject) => {
		const existing = root.querySelector<T>(selector);
		if (existing) return resolve(existing);

		const observer = new MutationObserver(() => {
			const el = root.querySelector<T>(selector);
			if (el) {
				observer.disconnect();
				resolve(el);
			}
		});
		observer.observe(root, { childList: true, subtree: true });

		signal?.addEventListener("abort", () => {
			observer.disconnect();
			reject(signal.reason);
		});
	});
}

/**
 * Calls `callback` for every element matching `selector` under `root`: those already present and any added later.
 * Returns a function that stops observing.
 */
export function observeElements<T extends Element = Element>(
	root: ParentNode & Node,
	selector: string,
	callback: (el: T) => void,
): () => void {
	const visit = (node: Node) => {
		if (!(node instanceof Element)) return;
		if (node.matches(selector)) callback(node as unknown as T);
		for (const el of node.querySelectorAll<T>(selector)) callback(el);
	};

	for (const el of root.querySelectorAll<T>(selector)) callback(el);

	const observer = new MutationObserver((mutations) => {
		for (const mutation of mutations) {
			for (const node of mutation.addedNodes) visit(node);
		}
	});
	observer.observe(root, { childList: true, subtree: true });
	return () => observer.disconnect();
}
