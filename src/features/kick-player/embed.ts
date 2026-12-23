import { slugFromKickSrc } from "./playlist";

// Bigscreen markup (destiny.gg web bundle): embeds are `.embed-frame` children of #embed, and the
// site adds this class to #embed when it closes the embed.
const KICK_IFRAME = 'iframe.embed-frame[src^="https://player.kick.com/"]';
const EMBED_FRAME = ".embed-frame";
const OFFLINE_CLASS = "stream-panel__embed--offline";
/** How often to look whether ours can take over from an iframe that was handed back for now. */
const LOOK_AGAIN_MS = 30_000;

export interface MountedEmbed {
	/** Our element, which took the iframe's place. */
	root: Element;
	/** Removes our element, putting the original iframe back when `restore` is set. */
	dispose(restore: boolean): void;
}

/**
 * Replaces live Kick iframes in `container` using `mount`, and tears the replacement down when
 * the site moves on to another embed or closes it. `mount` must put its root in the iframe's
 * place; `fail` hands the slot back to the iframe, for good unless `retry` is set. Then `find` is
 * asked every now and then, and `mount` is called again with the first answer that isn't null.
 * Returns a stop function that also restores the iframe.
 */
export function watchKickEmbeds<T>(
	container: HTMLElement,
	mount: (
		iframe: HTMLIFrameElement,
		slug: string,
		fail: (retry?: boolean) => void,
		found: T | null,
	) => MountedEmbed,
	find: (slug: string) => Promise<T | null>,
): () => void {
	// Iframes we've handed back after a failure; mounting them again at once would loop.
	const skipped = new WeakSet<HTMLIFrameElement>();
	let current: MountedEmbed | null = null;
	let stopped = false;

	const release = (restore: boolean) => {
		const mounted = current;
		current = null;
		mounted?.dispose(restore);
	};

	const replace = (
		iframe: HTMLIFrameElement,
		slug: string,
		found: T | null,
	) => {
		release(false);
		skipped.delete(iframe);
		let mounted: MountedEmbed | null = null;
		const fail = (retry = false) => {
			skipped.add(iframe);
			if (mounted && current === mounted) release(true);
			if (retry) lookAgain(iframe, slug);
		};
		mounted = mount(iframe, slug, fail, found);
		if (skipped.has(iframe)) mounted.dispose(true);
		else current = mounted;
	};

	const lookAgain = (iframe: HTMLIFrameElement, slug: string) => {
		const isGone = () => stopped || !container.contains(iframe);
		window.setTimeout(async () => {
			if (isGone()) return;
			const found = await find(slug).catch(() => null);
			if (isGone()) return;
			// Don't throw the viewer out of its fullscreen.
			if (found === null || document.fullscreenElement === iframe)
				lookAgain(iframe, slug);
			else replace(iframe, slug, found);
		}, LOOK_AGAIN_MS);
	};

	const check = () => {
		const iframe = container.querySelector<HTMLIFrameElement>(KICK_IFRAME);
		const slug = iframe && !skipped.has(iframe) && slugFromKickSrc(iframe.src);
		if (iframe && slug) {
			replace(iframe, slug, null);
			return;
		}

		if (!current) return;
		const root = current.root;
		const replaced = Array.from(container.querySelectorAll(EMBED_FRAME)).some(
			(el) => el !== root,
		);
		if (replaced || container.classList.contains(OFFLINE_CLASS)) release(false);
	};

	const observer = new MutationObserver(check);
	observer.observe(container, {
		childList: true,
		attributes: true,
		attributeFilter: ["class"],
	});
	check();

	return () => {
		stopped = true;
		observer.disconnect();
		release(true);
	};
}
