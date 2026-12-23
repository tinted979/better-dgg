import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type MountedEmbed, watchKickEmbeds } from "./embed";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let embed: HTMLDivElement;
let stop: () => void = () => {};
const find = vi.fn(async (_slug: string): Promise<string | null> => null);

function kickIframe(slug: string): HTMLIFrameElement {
	const iframe = document.createElement("iframe");
	iframe.className = "embed-frame";
	iframe.src = `https://player.kick.com/${slug}?autoplay=true`;
	return iframe;
}

/** Mounts like the real feature: our element takes the iframe's place. */
function fakeMount() {
	const failures = new Map<string, (retry?: boolean) => void>();
	const mount = vi.fn(
		(
			iframe: HTMLIFrameElement,
			slug: string,
			fail: (retry?: boolean) => void,
			_found: string | null,
		) => {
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
	find.mockReset().mockResolvedValue(null);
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
		stop = watchKickEmbeds(embed, mount, find);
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
		stop = watchKickEmbeds(embed, mount, find);
		expect(mount).not.toHaveBeenCalled();
	});

	it("tears down when the site switches to another embed", async () => {
		embed.append(kickIframe("destiny"));
		const { mount } = fakeMount();
		stop = watchKickEmbeds(embed, mount, find);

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
		stop = watchKickEmbeds(embed, mount, find);

		embed.classList.add("stream-panel__embed--offline");
		await flush();
		expect(embed.querySelector(".ours")).toBeNull();
	});

	it("hands the slot back to the iframe on failure, without remounting it", async () => {
		const iframe = kickIframe("destiny");
		embed.append(iframe);
		const { mount, failures } = fakeMount();
		stop = watchKickEmbeds(embed, mount, find);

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
		stop = watchKickEmbeds(embed, mount, find);

		stop();
		stop = () => {};
		expect(iframe.parentNode).toBe(embed);
		expect(embed.querySelector(".ours")).toBeNull();
	});
});

describe("an iframe that was handed back for now", () => {
	let iframe: HTMLIFrameElement;
	let mount: ReturnType<typeof fakeMount>["mount"];
	let failures: ReturnType<typeof fakeMount>["failures"];

	const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

	beforeEach(async () => {
		vi.useFakeTimers();
		iframe = kickIframe("destiny");
		embed.append(iframe);
		({ mount, failures } = fakeMount());
		stop = watchKickEmbeds(embed, mount, find);
		failures.get("destiny")?.(true);
	});

	afterEach(() => {
		vi.useRealTimers();
		Reflect.deleteProperty(document, "fullscreenElement");
	});

	it("is replaced once there's something to play", async () => {
		await wait(29_000);
		expect(iframe.parentNode).toBe(embed);
		expect(find).not.toHaveBeenCalled();
		await wait(61_000);
		expect(find).toHaveBeenCalledTimes(3);
		expect(find).toHaveBeenCalledWith("destiny");
		expect(mount).toHaveBeenCalledTimes(1);
		expect(iframe.parentNode).toBe(embed);

		find.mockResolvedValue("stream");
		await wait(30_000);
		expect(mount).toHaveBeenCalledTimes(2);
		expect(mount.mock.calls[1]?.[3]).toBe("stream");
		expect(embed.querySelector(".ours")).not.toBeNull();
		expect(iframe.parentNode).toBeNull();

		// That's the end of it, unless it fails again.
		await wait(120_000);
		expect(find).toHaveBeenCalledTimes(4);
		failures.get("destiny")?.(true);
		expect(iframe.parentNode).toBe(embed);
		await wait(30_000);
		expect(mount).toHaveBeenCalledTimes(3);
	});

	it("keeps looking when that fails", async () => {
		find.mockRejectedValueOnce(new Error("timed out"));
		await wait(30_000);
		find.mockResolvedValue("stream");
		await wait(30_000);
		expect(mount).toHaveBeenCalledTimes(2);
	});

	it("is left alone after the viewer chose it", async () => {
		find.mockResolvedValue("stream");
		await wait(30_000);
		failures.get("destiny")?.();
		await wait(120_000);
		expect(find).toHaveBeenCalledTimes(1);
		expect(mount).toHaveBeenCalledTimes(2);
		expect(iframe.parentNode).toBe(embed);
	});

	it("isn't replaced while it's in fullscreen", async () => {
		const fullscreen = vi.fn<() => Element | null>(() => iframe);
		Object.defineProperty(document, "fullscreenElement", {
			configurable: true,
			get: fullscreen,
		});
		find.mockResolvedValue("stream");
		await wait(60_000);
		expect(mount).toHaveBeenCalledTimes(1);
		fullscreen.mockReturnValue(null);
		await wait(30_000);
		expect(mount).toHaveBeenCalledTimes(2);
	});

	it.each([
		["the site closed it", () => iframe.remove()],
		["the feature was stopped", () => stop()],
	])("is forgotten when %s", async (_name, end) => {
		end();
		await wait(60_000);
		expect(find).not.toHaveBeenCalled();
	});

	it.each([
		["the site closed it", () => iframe.remove()],
		["the feature was stopped", () => stop()],
	])("is forgotten when %s during the look", async (_name, end) => {
		find.mockImplementation(async () => {
			end();
			return "stream";
		});
		await wait(60_000);
		expect(find).toHaveBeenCalledTimes(1);
		expect(mount).toHaveBeenCalledTimes(1);
	});
});
