import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type MountedEmbed, watchKickEmbeds } from "./embed";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let embed: HTMLDivElement;
let stop: () => void = () => {};

function kickIframe(slug: string): HTMLIFrameElement {
	const iframe = document.createElement("iframe");
	iframe.className = "embed-frame";
	iframe.src = `https://player.kick.com/${slug}?autoplay=true`;
	return iframe;
}

/** Mounts like the real feature: our element takes the iframe's place. */
function fakeMount() {
	const failures = new Map<string, () => void>();
	const mount = vi.fn(
		(iframe: HTMLIFrameElement, slug: string, fail: () => void) => {
			failures.set(slug, fail);
			const root = document.createElement("div");
			root.className = "embed-frame ours";
			root.dataset.slug = slug;
			iframe.replaceWith(root);
			const dispose = vi.fn((restore: boolean) => {
				if (restore && root.parentNode) root.replaceWith(iframe);
				else root.remove();
			});
			return { root, dispose } satisfies MountedEmbed;
		},
	);
	return { mount, failures };
}

beforeEach(() => {
	// Kept out of the document: happy-dom logs an error for every connected iframe it won't load.
	embed = document.createElement("div");
	embed.id = "embed";
	embed.innerHTML = `<div class="offline-image"></div>`;
});

afterEach(() => {
	stop();
	stop = () => {};
});

describe("watchKickEmbeds", () => {
	it("replaces a Kick iframe that's already there and one added later", async () => {
		embed.append(kickIframe("destiny"));
		const { mount } = fakeMount();
		stop = watchKickEmbeds(embed, mount);
		expect(embed.querySelector(".ours")?.getAttribute("data-slug")).toBe(
			"destiny",
		);

		embed.append(kickIframe("xqc"));
		await flush();
		expect(mount).toHaveBeenCalledTimes(2);
		expect(embed.querySelectorAll(".ours")).toHaveLength(1);
		expect(embed.querySelector(".ours")?.getAttribute("data-slug")).toBe("xqc");
	});

	it("ignores non-Kick embeds", () => {
		const twitch = document.createElement("iframe");
		twitch.className = "embed-frame";
		twitch.src = "https://player.twitch.tv/?channel=destiny";
		embed.append(twitch);
		const { mount } = fakeMount();
		stop = watchKickEmbeds(embed, mount);
		expect(mount).not.toHaveBeenCalled();
	});

	it("tears down when the site switches to another embed", async () => {
		embed.append(kickIframe("destiny"));
		const { mount } = fakeMount();
		stop = watchKickEmbeds(embed, mount);

		const twitch = document.createElement("iframe");
		twitch.className = "embed-frame";
		twitch.src = "https://player.twitch.tv/?channel=destiny";
		embed.append(twitch);
		await flush();

		expect(mount.mock.results[0]?.value.dispose).toHaveBeenCalledWith(false);
		expect(embed.querySelector(".ours")).toBeNull();
	});

	it("tears down when the site closes the embed", async () => {
		embed.append(kickIframe("destiny"));
		const { mount } = fakeMount();
		stop = watchKickEmbeds(embed, mount);

		embed.classList.add("stream-panel__embed--offline");
		await flush();
		expect(embed.querySelector(".ours")).toBeNull();
	});

	it("hands the slot back to the iframe on failure, without remounting it", async () => {
		const iframe = kickIframe("destiny");
		embed.append(iframe);
		const { mount, failures } = fakeMount();
		stop = watchKickEmbeds(embed, mount);

		failures.get("destiny")?.();
		await flush();
		expect(iframe.parentNode).toBe(embed);
		expect(embed.querySelector(".ours")).toBeNull();
		expect(mount).toHaveBeenCalledTimes(1);
	});

	it("restores the iframe when stopped", () => {
		const iframe = kickIframe("destiny");
		embed.append(iframe);
		const { mount } = fakeMount();
		stop = watchKickEmbeds(embed, mount);

		stop();
		stop = () => {};
		expect(iframe.parentNode).toBe(embed);
		expect(embed.querySelector(".ours")).toBeNull();
	});
});
