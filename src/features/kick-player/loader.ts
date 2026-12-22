import type {
	HlsConfig,
	Loader,
	LoaderCallbacks,
	LoaderConfiguration,
	PlaylistLoaderContext,
} from "hls.js";
import Hls from "hls.js";

type PlaylistLoaderClass = new (
	config: HlsConfig,
) => Loader<PlaylistLoaderContext>;

/** Local epoch ms at which a playlist request was sent and its first byte arrived. */
export interface RequestTiming {
	sent: number;
	firstByte: number;
}

export interface PlaylistLoaderOptions {
	/** Applied to every downloaded playlist before hls.js parses it. */
	transform: (text: string, timing: RequestTiming | null) => string;
	/**
	 * Downloads the multivariant playlist instead of hls.js. Kick's live one only allows Kick's
	 * own origin for some channels, so it has to bypass CORS; the playlists it lists don't.
	 */
	fetchManifest?: (url: string) => Promise<string>;
}

/** hls.js playlist loader that lets us rewrite playlists and fetch the manifest ourselves. */
export function createPlaylistLoader({
	transform,
	fetchManifest,
}: PlaylistLoaderOptions): PlaylistLoaderClass {
	const Base = Hls.DefaultConfig.loader as unknown as PlaylistLoaderClass;
	return class extends Base {
		private cancelled = false;

		load(
			context: PlaylistLoaderContext,
			config: LoaderConfiguration,
			callbacks: LoaderCallbacks<PlaylistLoaderContext>,
		): void {
			if (context.type === "manifest" && fetchManifest) {
				this.loadManifest(context, callbacks, fetchManifest);
				return;
			}
			super.load(context, config, {
				...callbacks,
				onSuccess: (response, stats, ctx, details) => {
					if (typeof response.data === "string") {
						// Not performance.timeOrigin: performance.now() can stop while the computer
						// sleeps, and doesn't follow corrections to the system clock.
						const origin = Date.now() - performance.now();
						response.data = transform(response.data, {
							sent: origin + stats.loading.start,
							firstByte: origin + (stats.loading.first || stats.loading.end),
						});
					}
					callbacks.onSuccess(response, stats, ctx, details);
				},
			});
		}

		abort(): void {
			this.cancelled = true;
			super.abort();
		}

		destroy(): void {
			this.cancelled = true;
			super.destroy();
		}

		private loadManifest(
			context: PlaylistLoaderContext,
			callbacks: LoaderCallbacks<PlaylistLoaderContext>,
			fetchText: (url: string) => Promise<string>,
		): void {
			this.context = context;
			const stats = this.stats;
			stats.loading.start = performance.now();
			fetchText(context.url).then(
				(text) => {
					if (this.cancelled) return;
					stats.loading.first = stats.loading.end = performance.now();
					stats.loaded = stats.total = text.length;
					callbacks.onSuccess(
						{ url: context.url, data: transform(text, null) },
						stats,
						context,
						null,
					);
				},
				(err: unknown) => {
					if (this.cancelled) return;
					stats.loading.end = performance.now();
					callbacks.onError(
						{ code: 0, text: String(err) },
						context,
						null,
						stats,
					);
				},
			);
		}
	};
}
