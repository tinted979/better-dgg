import { log } from "../../lib/log";
import { HttpError } from "../../lib/request";
import { getSetting } from "../../lib/settings";
import { Controls, MUTED_KEY, QUALITY_KEY, VOLUME_KEY } from "./controls";
import { AUTO, KickEngine } from "./engine";
import {
	fetchChannel,
	fetchLiveChannel,
	fetchRecordingUrl,
	type LiveChannel,
} from "./kick-api";

const POLL_MS = 60_000;
/** At first, ask for the channel again until this long has passed if Kick can't be reached. */
const LOOKUP_MS = 10_000;
const LOOKUP_RETRY_MS = 2000;
/** Short, so that a request that gets no answer leaves time for another one. */
const LOOKUP_TIMEOUT_MS = 5000;

/** Whether Kick answered and refused, so that asking again right away won't help. */
const isRefusal = (err: unknown): boolean =>
	err instanceof HttpError && err.status < 500;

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

	/**
	 * Plays `channel`, or else looks it up. Rejects when there's nothing to play, so the caller can put
	 * Kick's embed back.
	 */
	async start(channel: LiveChannel | null = null): Promise<void> {
		channel ??= await this.lookUp();
		if (this.destroyed) return;
		if (!channel) throw new Error(`${this.slug} is offline`);
		this.startEngine(channel);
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

	/** Doesn't give up at once: Kick's embed would start playing, only to be replaced again later. */
	private async lookUp(): Promise<LiveChannel | null> {
		const giveUpAt = Date.now() + LOOKUP_MS;
		while (!this.destroyed) {
			try {
				return await fetchLiveChannel(this.slug, LOOKUP_TIMEOUT_MS);
			} catch (err) {
				if (this.destroyed) break;
				if (isRefusal(err) || Date.now() >= giveUpAt) throw err;
				log.debug("kick player: channel lookup failed", err);
			}
			await new Promise((resolve) =>
				window.setTimeout(resolve, LOOKUP_RETRY_MS),
			);
		}
		return null;
	}

	private startEngine(channel: LiveChannel): void {
		const autoMuted = this.engine?.autoMuted ?? false;
		const paused = this.engine?.keepPaused ?? false;
		this.engine?.destroy();
		this.livestreamId = channel.livestreamId;
		const engine = new KickEngine({
			video: this.video,
			liveUrl: channel.playbackUrl,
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
			if (isRefusal(err)) return null;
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
			const { isLive, playbackUrl } = channel;
			if (isLive && playbackUrl && channel.livestreamId !== this.livestreamId) {
				log.debug(`kick player: ${this.slug} started a new stream`);
				this.startEngine({ ...channel, playbackUrl });
				return;
			}
			this.engine?.setLive(isLive);
			if (isLive) await this.findRecording();
		} catch (err) {
			log.debug("kick player: channel poll failed", err);
		}
	}
}
