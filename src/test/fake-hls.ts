// Stand-in for hls.js, driven by hand from tests. Use it with:
//   vi.mock("hls.js", async () => ({
//     default: (await import("../../test/fake-hls")).FakeHls,
//   }));
import type { LoadPolicy } from "hls.js";
import { vi } from "vitest";
import { parseSegments } from "../features/kick-player/playlist";

type Handler = (event: string, data: unknown) => void;

interface FakeContext {
	type: string;
	/** What the "server" answers with. */
	text: string;
}

interface FakeCallbacks {
	onSuccess(
		response: { url: string; data: string },
		stats: unknown,
		context: FakeContext,
		details: unknown,
	): void;
}

class FakeLoader {
	stats = { loading: { start: 0, first: 0, end: 0 } };

	load(context: FakeContext, _config: unknown, callbacks: FakeCallbacks): void {
		const now = performance.now();
		this.stats.loading = { start: now, first: now, end: now };
		callbacks.onSuccess(
			{ url: "", data: context.text },
			this.stats,
			context,
			null,
		);
	}

	abort(): void {}
	destroy(): void {}
}

interface FakeFragment {
	start: number;
	duration: number;
	programDateTime: number | null;
}

export class FakeHls {
	static readonly Events = {
		MANIFEST_PARSED: "manifestParsed",
		LEVEL_LOADED: "levelLoaded",
		LEVEL_SWITCHED: "levelSwitched",
		FRAG_BUFFERED: "fragBuffered",
		ERROR: "error",
	};
	static readonly ErrorTypes = {
		MEDIA_ERROR: "mediaError",
		NETWORK_ERROR: "networkError",
	};
	static readonly ErrorDetails = {
		MEDIA_SOURCE_REQUIRES_RESET: "mediaSourceRequiresReset",
	};
	static readonly DefaultConfig = { loader: FakeLoader };
	static isSupported(): boolean {
		return true;
	}

	static instances: FakeHls[] = [];
	/** The instance created last. */
	static get last(): FakeHls {
		const hls = FakeHls.instances.at(-1);
		if (!hls) throw new Error("no Hls instance yet");
		return hls;
	}

	url = "";
	levels: { height: number; frameRate: number }[] = [];
	loadLevel = -1;
	latestLevelDetails: { fragments: FakeFragment[]; live: boolean } | null =
		null;
	liveSyncPosition: number | null = null;
	/** How many seconds `playingDate` is off, as with a segment that wasn't finished when it loaded. */
	playingDateError = 0;
	readonly startLoad = vi.fn();
	readonly stopLoad = vi.fn();
	readonly recoverMediaError = vi.fn(() => this.emptyMedia());
	readonly destroy = vi.fn(() => {
		this.emptyMedia();
		this.media = null;
	});
	private media: HTMLVideoElement | null = null;
	private playingLevel = -1;
	private readonly handlers = new Map<string, Handler[]>();

	constructor(
		private readonly config: {
			pLoader: new (config: unknown) => FakeLoader;
			fragLoadPolicy?: LoadPolicy;
		},
	) {
		FakeHls.instances.push(this);
	}

	on(event: string, handler: Handler): void {
		this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
	}

	loadSource(url: string): void {
		this.url = url;
	}

	attachMedia(media: HTMLVideoElement): void {
		this.media = media;
		this.emptyMedia();
	}

	/** Browsers forget everything about the previous source. */
	private emptyMedia(): void {
		this.media?.dispatchEvent(new Event("emptied"));
	}

	get currentLevel(): number {
		return this.playingLevel;
	}
	set currentLevel(index: number) {
		this.loadLevel = index;
		this.playingLevel = index;
	}
	/** Only takes effect with the next fragment, so `currentLevel` stays behind. */
	set nextLevel(index: number) {
		this.loadLevel = index;
	}
	get autoLevelEnabled(): boolean {
		return this.loadLevel === -1;
	}

	get playingDate(): Date | null {
		const first = this.latestLevelDetails?.fragments[0];
		if (!this.media || first?.programDateTime == null) return null;
		const offset = this.media.currentTime - first.start + this.playingDateError;
		return new Date(first.programDateTime + offset * 1000);
	}

	// ── for tests ──

	emit(event: string, data: unknown = {}): void {
		for (const handler of this.handlers.get(event) ?? []) handler(event, data);
	}

	parseManifest(heights: number[]): void {
		this.levels = heights.map((height) => ({ height, frameRate: 60 }));
		this.emit(FakeHls.Events.MANIFEST_PARSED);
	}

	/** Downloads a media playlist through the configured loader. Returns what hls.js would parse. */
	loadPlaylist(text: string): string {
		let parsed = "";
		new this.config.pLoader(this.config).load({ type: "level", text }, null, {
			onSuccess: (response) => {
				parsed = response.data;
			},
		});
		const segments = parseSegments(parsed);
		// Like hls.js, keep the timeline of the previous playlist when this one updates it.
		const previous = this.latestLevelDetails?.fragments[0];
		const date = segments[0]?.date;
		const start =
			previous?.programDateTime != null && date != null
				? previous.start + (date - previous.programDateTime) / 1000
				: 0;
		const fragments = segments.map((s) => ({
			start: start + s.start,
			duration: s.duration,
			programDateTime: s.date,
		}));
		const details = { fragments, live: !parsed.includes("#EXT-X-ENDLIST") };
		this.latestLevelDetails = details;
		this.emit(FakeHls.Events.LEVEL_LOADED, { details });
		return parsed;
	}

	fail(type: "mediaError" | "networkError", details: string, code = 0): void {
		this.emit(FakeHls.Events.ERROR, {
			fatal: true,
			type,
			details,
			response: { code },
		});
	}

	/** The longest hls.js waits before it requests a segment again. */
	get maxSegmentRetryDelay(): number | undefined {
		return this.config.fragLoadPolicy?.default.errorRetry?.maxRetryDelayMs;
	}

	/** Whether hls.js would request a segment again after `count` failures, the last with `code`. */
	retriesSegment(code: number, count = 0): boolean {
		const retry = count < 6 && code !== 0 && (code < 400 || code > 499);
		const config = this.config.fragLoadPolicy?.default.errorRetry;
		const response = { url: "", code };
		return (
			config?.shouldRetry?.(config, count, false, response, retry) ?? retry
		);
	}

	/** A segment of a live stream failed too often in every quality: hls.js goes on with the next. */
	skipSegment(code = 0): void {
		this.emit(FakeHls.Events.ERROR, {
			fatal: false,
			type: FakeHls.ErrorTypes.NETWORK_ERROR,
			details: "fragLoadError",
			frag: { gap: true },
			response: { code },
		});
	}

	/** A decode error, which hls.js recovers from by itself. It then picks the quality by itself, too. */
	resetMedia(): void {
		const paused = this.media?.paused;
		this.emptyMedia();
		this.loadLevel = this.playingLevel = -1;
		this.emit(FakeHls.Events.ERROR, {
			fatal: false,
			type: FakeHls.ErrorTypes.MEDIA_ERROR,
			details: FakeHls.ErrorDetails.MEDIA_SOURCE_REQUIRES_RESET,
		});
		if (!paused) void this.media?.play();
	}
}
