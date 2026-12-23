import Hls from "hls.js";
import { log } from "../../lib/log";
import { HttpError } from "../../lib/request";
import { getSetting } from "../../lib/settings";
import { Controls, MUTED_KEY, QUALITY_KEY, VOLUME_KEY } from "./controls";
import { AUTO, KickEngine } from "./engine";
import { fetchChannel, fetchRecordingUrl, type KickChannel } from "./kick-api";

const POLL_MS = 60_000;

/** One replaced Kick embed: looks the channel up, plays it and keeps it current. */
export class KickPlayer {
	readonly root: HTMLDivElement;
	private readonly video = document.createElement("video");
	private readonly controls: Controls;
	private engine: KickEngine | null = null;
	private livestreamId: number | null = null;
	private pollTimer = 0;
	private destroyed = false;

	constructor(
		private readonly slug: string,
		onFallback: () => void,
	) {
		this.video.volume = getSetting(VOLUME_KEY, 1);
		this.video.muted = getSetting(MUTED_KEY, false);
		this.controls = new Controls(this.video, { onFallback });
		this.root = this.controls.root;
	}

	/** Rejects when the stream can't be played here, so the caller can put Kick's embed back. */
	async start(): Promise<void> {
		if (!Hls.isSupported()) throw new Error("this browser can't play HLS");
		const channel = await fetchChannel(this.slug);
		if (this.destroyed) return;
		if (!channel.isLive || !channel.playbackUrl)
			throw new Error(`${this.slug} is offline`);
		this.startEngine(channel, channel.playbackUrl);
		this.pollTimer = window.setInterval(() => this.poll(), POLL_MS);
	}

	destroy(): void {
		this.destroyed = true;
		window.clearInterval(this.pollTimer);
		this.engine?.destroy();
		this.engine = null;
		this.controls.destroy();
		this.video.removeAttribute("src");
		this.video.load();
	}

	private startEngine(channel: KickChannel, liveUrl: string): void {
		const autoMuted = this.engine?.autoMuted ?? false;
		const paused = this.engine?.keepPaused ?? false;
		this.engine?.destroy();
		this.livestreamId = channel.livestreamId;
		const engine = new KickEngine({
			video: this.video,
			liveUrl,
			startTime: channel.startTime,
			quality: getSetting(QUALITY_KEY, AUTO),
			refreshLiveUrl: () => this.fetchLiveUrl(),
			onChange: () => this.controls.render(),
		});
		// Still muted from the last stream: keep offering to unmute.
		engine.autoMuted = autoMuted;
		this.engine = engine;
		this.controls.setEngine(engine);
		engine.start(paused);
		void this.findRecording();
	}

	private async fetchLiveUrl(): Promise<string | null> {
		try {
			const channel = await fetchChannel(this.slug);
			return channel.isLive ? channel.playbackUrl : null;
		} catch (err) {
			// Kick answered and refused, so asking again won't help.
			if (err instanceof HttpError && err.status < 500) return null;
			throw err;
		}
	}

	private async findRecording(): Promise<void> {
		const engine = this.engine;
		if (!engine || engine.hasRecording) return;
		try {
			const url = await fetchRecordingUrl(this.slug, this.livestreamId);
			if (url && engine === this.engine) engine.setRecording(url);
			else if (!url)
				log.debug(`kick player: no recording yet for ${this.slug}`);
		} catch (err) {
			log.debug("kick player: recording lookup failed", err);
		}
	}

	private async poll(): Promise<void> {
		try {
			const channel = await fetchChannel(this.slug);
			if (this.destroyed) return;
			if (
				channel.isLive &&
				channel.playbackUrl &&
				channel.livestreamId !== this.livestreamId
			) {
				log.debug(`kick player: ${this.slug} started a new stream`);
				this.startEngine(channel, channel.playbackUrl);
				return;
			}
			this.engine?.setLive(channel.isLive);
			if (channel.isLive) await this.findRecording();
		} catch (err) {
			log.debug("kick player: channel poll failed", err);
		}
	}
}
