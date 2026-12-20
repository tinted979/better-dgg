import { slugFromKickSrc } from "./playlist";

// Bigscreen markup (destiny.gg web bundle): embeds are `.embed-frame` children of #embed, and the
// site adds this class to #embed when it closes the embed.
const KICK_IFRAME = 'iframe.embed-frame[src^="https://player.kick.com/"]';
const EMBED_FRAME = ".embed-frame";
const OFFLINE_CLASS = "stream-panel__embed--offline";

export interface MountedEmbed {
	/** Our element, which took the iframe's place. */
	root: Element;
	/** Removes our element, putting the original iframe back when `restore` is set. */
	dispose(restore: boolean): void;
}

/**
 * Replaces live Kick iframes in `container` using `mount`, and tears the replacement down when
 * the site moves on to another embed or closes it. `mount` must put its root in the iframe's
 * place; `fail` hands the slot back to the iframe for good. Returns a stop function that also
 * restores the iframe.
 */
export function watchKickEmbeds(
	container: HTMLElement,
	mount: (
		iframe: HTMLIFrameElement,
		slug: string,
		fail: () => void,
	) => MountedEmbed,
): () => void {
	// Iframes we've handed back after a failure; mounting them again would loop.
	const skipped = new WeakSet<HTMLIFrameElement>();
	let current: MountedEmbed | null = null;

	const release = (restore: boolean) => {
		const mounted = current;
		current = null;
		mounted?.dispose(restore);
	};

	const check = () => {
		const iframe = container.querySelector<HTMLIFrameElement>(KICK_IFRAME);
		const slug = iframe && !skipped.has(iframe) && slugFromKickSrc(iframe.src);
		if (iframe && slug) {
			release(false);
			let mounted: MountedEmbed | null = null;
			const fail = () => {
				skipped.add(iframe);
				if (mounted && current === mounted) release(true);
			};
			mounted = mount(iframe, slug, fail);
			if (skipped.has(iframe)) mounted.dispose(true);
			else current = mounted;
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
		observer.disconnect();
		release(true);
	};
}
