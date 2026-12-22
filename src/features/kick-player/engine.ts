import type { ErrorData, LevelDetails } from "hls.js";
import Hls from "hls.js";
import { log } from "../../lib/log";
import { gmGetText } from "../../lib/request";
import { ServerClock } from "./clock";
import { createPlaylistLoader, type RequestTiming } from "./loader";
import { MaxWindow } from "./max-window";
import {
	isMediaPlaylist,
	parseSegments,
	pickLevelForHeight,
	pickQuality,
	qualityLabel,
	rewritePlaylist,
	type Segment,
	serverTimeOf,
	timeForDate,
} from "./playlist";

/** "live": Kick's low-latency feed. "dvr": the recording of the whole stream. */
export type Mode = "live" | "dvr";

export const AUTO = "auto";

/**
 * Latency (seconds behind Kick's server clock) held on the live feed. It's measured rather than
 * fixed: the newest buffered frame lags the server by a delivery delay that varies with the CDN
 * edge, quality and Kick's packaging, and grows in bursts as chunks arrive. The target is the
 * worst delivery delay over the last DELAY_WINDOW_MS plus a safety buffer, so the buffer never
 * runs dry. Until the window has filled, the previous (or initial) target is used.
 *
 * Latency and delivery delay share the server-clock estimate, so its error cancels out: holding
 * the target amounts to holding a buffer, which is measured locally.
 */
const LIVE_TARGET_INITIAL_S = 2;
const LIVE_TARGET_MIN_S = 1;
/** Far enough that a slow feed never ends up below its own delivery delay. */
const LIVE_TARGET_MAX_S = 10;
/** Long enough to span a few segment boundaries, where delivery pauses. */
const DELAY_WINDOW_MS = 15_000;
/** Longer than the 1s that browsers slow timers down to in background tabs. */
const DELAY_MAX_GAP_MS = 5_000;
/**
 * Buffer kept on top of the worst delivery delay. Firefox resets its decoders whenever playback
 * reaches the end of the buffer, so it shouldn't get close. Each stall adds a step, eased back
 * after a while without one.
 */
const SAFETY_MIN_S = 0.5;
const SAFETY_MAX_S = 1.5;
const SAFETY_STEP_S = 0.25;
const SAFETY_RELAX_MS = 120_000;
/** Stop speeding up if the buffer gets this thin, whatever the target says. */
const BUFFER_FLOOR_S = 0.3;
/** Playback within this many seconds of the target counts as live. */
const AT_LIVE_SLACK_S = 1.5;
/**
 * The controller changes speed only outside this band around the target, and back to normal
 * once within CORRECTION_DONE_S: every speed change can click, so steady playback stays at 1×.
 */
const CORRECTION_START_S = 0.6;
const CORRECTION_DONE_S = 0.1;
/**
 * Corrections resample instead of time-stretching (`preservesPitch = false`), which avoids the
 * clicks and warble of pitch correction; at ±3% the pitch shift is about half a semitone.
 */
const CATCH_UP_RATE = 1.03;
const SLOW_DOWN_RATE = 0.97;
/** Minimum time at normal speed between corrections, so the speed can't flap. */
const CORRECTION_COOLDOWN_MS = 5_000;
/** Further than this behind the target with enough buffered, jump instead of speeding up. */
const JUMP_THRESHOLD_S = 4;
/** Leave the live feed for the recording when playback gets this close to its oldest segment. */
const LIVE_LEAVE_MARGIN_MS = 6_000;
/** A live start position must leave at least this much room, or the leave rule would bounce it straight back. */
const LIVE_MIN_START_OFFSET_S = 12;
/** Go back to the live feed when recording playback gets this close to the recording's end. */
const DVR_CATCHUP_MARGIN_MS = 4_000;
/** Distance from the newest segment when the low-latency path isn't available. */
const LIVE_SYNC_S = 6;
/** Auto quality on the live feed steps down after this many stalls within the window. */
const STALLS_TO_DOWNGRADE = 2;
const STALL_WINDOW_MS = 20_000;
/**
 * Smooth playback needed before Auto tries the next quality up again. Doubles with every try, so
 * a connection that can't keep up isn't tested over and over.
 */
const STALL_CAP_HOLD_MS = 120_000;
const STALL_CAP_HOLD_MAX_MS = 1_800_000;
/** Let the player's size settle (fullscreen transitions, dragging) before re-picking the quality. */
const RESIZE_SETTLE_MS = 1_000;
/** Stalls this soon after loading a source are just startup. */
const STARTUP_GRACE_MS = 5_000;
/** A pause shorter than this isn't a choice to fall behind; double-clicking for fullscreen makes one. */
const BRIEF_PAUSE_MS = 1_000;
/** Network errors are retried until something plays, waiting twice as long each time up to this. */
const NETWORK_RETRY_MAX_MS = 15_000;
/** Tell the viewer once this many retries in a row have failed. */
const RETRIES_BEFORE_NOTICE = 3;
/** Give up when decoding fails more often than this within the window. */
const MAX_MEDIA_RECOVERIES = 2;
const MEDIA_RECOVERY_WINDOW_MS = 60_000;

export interface EngineOptions {
	video: HTMLVideoElement;
	liveUrl: string;
	/** Fallback start of the stream (ms) until the recording gives an exact one. */
	startTime: number | null;
	quality: string;
	/** Resolves to null when Kick has no live playlist to offer; rejects when Kick can't be reached. */
	refreshLiveUrl: () => Promise<string | null>;
	onChange: () => void;
}

export interface Timeline {
	/** Server-clock ms of the stream's first frame. */
	start: number;
	/** Server-clock ms of the live position. */
	end: number;
	/** Server-clock ms currently playing, if known. */
	position: number | null;
}

export class KickEngine {
	mode: Mode = "live";
	/** Set when the browser refused autoplay with sound and playback started muted instead. */
	autoMuted = false;
	/** Shown to the viewer while playback is broken. */
	error: string | null = null;

	private readonly video: HTMLVideoElement;
	private readonly clock = new ServerClock();
	private hls: Hls | null = null;
	private liveUrl: string;
	private recordingUrl: string | null = null;
	private isLive = true;
	private qualityPref: string;
	private userRate = 1;
	private streamStart: number | null;
	/** Date.now() minus the newest live frame's date; the live edge when the clock isn't synced. */
	private edgeOffset: number | null = null;
	private recordingEnd: number | null = null;
	/** The current live session plays segments still being produced (see `expandPrefetch`). */
	private lowLatency = false;
	/** Keep latency at the target. Off once the viewer pauses or seeks back on their own. */
	private followLive = false;
	/** Resuming before this time (ms) goes back to following live (see BRIEF_PAUSE_MS). */
	private refollowUntil = 0;
	private liveTarget = LIVE_TARGET_INITIAL_S;
	/** Seconds between the server clock and the newest buffered frame, over the recent window. */
	private readonly deliveryDelay = new MaxWindow(
		DELAY_WINDOW_MS,
		DELAY_MAX_GAP_MS,
	);
	private safety = SAFETY_MIN_S;
	private lastStallAt = 0;
	/** Current latency correction: speeding up (1), slowing down (-1) or none (0). */
	private correcting: -1 | 0 | 1 = 0;
	private correctionEndedAt = 0;
	private lastDebugAt = 0;
	private pendingStart: number | null = null;
	private awaitingStart = false;
	/** Server-clock ms last playing or asked for: where to resume after an error. */
	private resumeDate: number | null = null;
	private loadedAt = 0;
	private stalls: number[] = [];
	/** Auto quality cap on the live feed after repeated stalls. */
	private liveAutoCap: number | null = null;
	/** When to raise the cap, and how long to wait for that after a stall. */
	private raiseCapAt = 0;
	private capHold = STALL_CAP_HOLD_MS;
	private session = 0;
	private networkRetries = 0;
	private retryTimer = 0;
	/** Times (ms) of recent media error recoveries. */
	private mediaRecoveries: number[] = [];
	private readonly resizeObserver: ResizeObserver;
	private resizeTimer = 0;
	private readonly timer: number;
	private destroyed = false;

	constructor(private readonly opts: EngineOptions) {
		this.video = opts.video;
		this.liveUrl = opts.liveUrl;
		this.qualityPref = opts.quality;
		this.streamStart = opts.startTime;
		this.timer = window.setInterval(() => this.tick(), 250);
		this.video.addEventListener("waiting", this.onWaiting);
		this.video.addEventListener("pause", this.onPause);
		this.video.addEventListener("play", this.onPlay);
		this.resizeObserver = new ResizeObserver(() => {
			window.clearTimeout(this.resizeTimer);
			this.resizeTimer = window.setTimeout(
				() => this.raiseAutoQuality(),
				RESIZE_SETTLE_MS,
			);
		});
		this.resizeObserver.observe(this.video);
	}

	start(): void {
		this.load("live", null, false);
	}

	destroy(): void {
		this.destroyed = true;
		window.clearInterval(this.timer);
		window.clearTimeout(this.resizeTimer);
		this.resizeObserver.disconnect();
		this.video.removeEventListener("waiting", this.onWaiting);
		this.video.removeEventListener("pause", this.onPause);
		this.video.removeEventListener("play", this.onPlay);
		this.destroyHls();
	}

	get hasRecording(): boolean {
		return this.recordingUrl !== null;
	}

	get live(): boolean {
		return this.isLive;
	}

	/** Playback speed chosen by the viewer (the latency controller adjusts around it). */
	get rate(): number {
		return this.userRate;
	}

	setRecording(url: string): void {
		this.recordingUrl = url;
		this.opts.onChange();
	}

	setLive(isLive: boolean): void {
		if (isLive === this.isLive) return;
		this.isLive = isLive;
		if (!isLive && this.mode === "live" && this.recordingUrl) {
			this.load("dvr", this.positionDate() ?? this.resumeDate);
		}
		this.opts.onChange();
	}

	// ── timeline ────────────────────────────────────────────────────────────

	timeline(): Timeline | null {
		const end = this.edgeDate();
		if (this.streamStart === null || end === null) return null;
		return { start: this.streamStart, end, position: this.positionDate() };
	}

	/** Seconds between Kick's server clock and the frame on screen. */
	latency(): number | null {
		const pos = this.positionDate();
		if (pos === null || !this.clock.synced) return null;
		return (this.clock.now() - pos) / 1000;
	}

	/** Seconds behind the live position. */
	behindLive(): number | null {
		const end = this.edgeDate();
		const pos = this.positionDate();
		return end === null || pos === null ? null : Math.max(0, end - pos) / 1000;
	}

	atLiveEdge(): boolean {
		const behind = this.behindLive();
		const slack = this.lowLatency ? AT_LIVE_SLACK_S : LIVE_SYNC_S + 4;
		return (
			this.isLive && this.mode === "live" && behind !== null && behind <= slack
		);
	}

	seekToDate(date: number): void {
		const edge = this.edgeDate();
		if (this.isLive && edge !== null && date >= edge - 3000) {
			this.goLive();
			return;
		}
		this.followLive = false;
		this.refollowUntil = 0;
		this.resumeDate = date;

		const segments = this.segments();
		const oldest = segments[0]?.date ?? null;
		const inLiveWindow =
			this.mode === "live" &&
			oldest !== null &&
			date >= oldest + LIVE_LEAVE_MARGIN_MS;
		if (this.mode === "dvr" || inLiveWindow || !this.recordingUrl) {
			const t = timeForDate(segments, date, true);
			if (t !== null) {
				this.video.currentTime = t;
				return;
			}
		}

		if (this.mode === "live" && this.recordingUrl) this.load("dvr", date);
		else if (this.mode === "dvr" && this.isLive) this.load("live", date);
	}

	seekBy(seconds: number): void {
		const pos = this.positionDate();
		if (pos !== null) this.seekToDate(pos + seconds * 1000);
	}

	goLive(): void {
		if (!this.isLive) return;
		if (this.mode === "live" && this.hls) {
			this.followLive = true;
			const target = this.lowLatency
				? timeForDate(this.segments(), this.liveTargetDate())
				: this.hls.liveSyncPosition;
			if (target != null) this.video.currentTime = target;
		} else {
			this.load("live", null);
		}
		if (this.video.paused) this.play();
	}

	// ── playback ────────────────────────────────────────────────────────────

	play(): void {
		this.video.play().catch((err: unknown) => {
			if (
				err instanceof DOMException &&
				err.name === "NotAllowedError" &&
				!this.video.muted
			) {
				this.video.muted = true;
				this.autoMuted = true;
				this.video.play().catch(() => {});
				this.opts.onChange();
			}
		});
	}

	setRate(rate: number): void {
		this.userRate = rate;
		// Slowing down is choosing to fall behind.
		if (rate < 1) this.followLive = false;
		this.correcting = 0;
		this.video.preservesPitch = true;
		this.video.defaultPlaybackRate = rate;
		this.video.playbackRate = rate;
		this.opts.onChange();
	}

	qualities(): string[] {
		return (this.hls?.levels ?? []).map((l) =>
			qualityLabel(l.height, l.frameRate),
		);
	}

	/** The saved preference ("auto" or a label) and the quality actually playing. */
	quality(): { selected: string; playing: string | null } {
		const level = this.hls?.levels[this.hls.currentLevel];
		return {
			selected: this.qualityPref,
			playing: level ? qualityLabel(level.height, level.frameRate) : null,
		};
	}

	setQuality(pref: string): void {
		this.qualityPref = pref;
		this.liveAutoCap = null;
		this.capHold = STALL_CAP_HOLD_MS;
		this.applyQuality();
		this.opts.onChange();
	}

	// ── sources ─────────────────────────────────────────────────────────────

	private load(
		mode: Mode,
		startDate: number | null,
		paused = this.hls !== null && this.video.paused,
	): void {
		const url = mode === "live" ? this.liveUrl : this.recordingUrl;
		if (!url || this.destroyed) return;
		this.destroyHls();
		const session = ++this.session;
		this.mode = mode;
		this.pendingStart = startDate;
		this.awaitingStart = true;
		this.resumeDate = startDate;
		this.lowLatency = false;
		// A requested position is where the viewer wants to be, not a delay to catch up on.
		this.followLive = mode === "live" && startDate === null;
		this.refollowUntil = 0;
		// While retrying, the notice stays up until something plays.
		if (this.networkRetries === 0) this.error = null;
		this.loadedAt = Date.now();
		this.stalls = [];
		// A new session can be served from elsewhere: measure its delivery afresh.
		this.deliveryDelay.clear();
		this.correcting = 0;
		this.video.preservesPitch = true;
		// Attaching a source resets the speed to the default one.
		this.video.defaultPlaybackRate = this.userRate;
		this.video.playbackRate = this.userRate;
		log.debug(`kick player: loading ${mode}`, startDate && new Date(startDate));

		const hls = new Hls({
			pLoader: createPlaylistLoader({
				transform: (text, timing) => this.rewrite(text, timing, session),
				fetchManifest: mode === "live" ? (u) => gmGetText(u) : undefined,
			}),
			// Play live segments while they're still downloading (they arrive in real time).
			progressive: mode === "live",
			liveSyncDuration: LIVE_SYNC_S,
			backBufferLength: 90,
			enableWebVTT: false,
			enableIMSC1: false,
			enableCEA708Captions: false,
		});
		this.hls = hls;
		hls.on(Hls.Events.MANIFEST_PARSED, () => {
			this.applyQuality();
			this.opts.onChange();
		});
		hls.on(Hls.Events.LEVEL_LOADED, (_e, data) =>
			this.onLevelLoaded(data.details),
		);
		hls.on(Hls.Events.LEVEL_SWITCHED, () => this.opts.onChange());
		// Media arriving, not just a playlist, is what shows the connection works again.
		hls.on(Hls.Events.FRAG_BUFFERED, () => {
			this.networkRetries = 0;
			this.error = null;
		});
		hls.on(Hls.Events.ERROR, (_e, data) => this.onError(hls, data));
		hls.loadSource(url);
		hls.attachMedia(this.video);
		if (!paused) this.play();
		this.opts.onChange();
	}

	private destroyHls(): void {
		this.session++;
		window.clearTimeout(this.retryTimer);
		this.hls?.destroy();
		this.hls = null;
	}

	private rewrite(
		text: string,
		timing: RequestTiming | null,
		session: number,
	): string {
		if (session !== this.session) return text;
		if (timing) this.clock.observe(text, timing.sent, timing.firstByte);
		if (!isMediaPlaylist(text)) return text;

		const live = this.mode === "live";
		// Low latency needs the server clock to place the start position.
		if (live && serverTimeOf(text) !== null && this.clock.synced)
			this.lowLatency = true;

		let startDate: number | null = null;
		if (this.awaitingStart) {
			this.awaitingStart = false;
			startDate = this.pendingStart;
			if (live && this.lowLatency) {
				// A requested position too close to expiring from the live window would bounce straight
				// back to the recording; start at the live target instead.
				const oldest = parseSegments(text)[0]?.date ?? null;
				const roomy =
					startDate !== null &&
					oldest !== null &&
					startDate >= oldest + LIVE_MIN_START_OFFSET_S * 1000;
				if (!roomy) {
					startDate = this.liveTargetDate();
					this.followLive = true;
				}
			}
		}
		return rewritePlaylist(text, {
			stripEndlist: !live && this.isLive,
			expandPrefetch: live && this.lowLatency,
			startDate,
			minStartOffset:
				live && !this.lowLatency && startDate !== null
					? LIVE_MIN_START_OFFSET_S
					: 0,
		});
	}

	private onLevelLoaded(details: LevelDetails): void {
		const first = details.fragments[0];
		const last = details.fragments.at(-1);
		if (last?.programDateTime == null) return;
		const end = last.programDateTime + last.duration * 1000;

		if (this.mode === "live") {
			this.edgeOffset = Date.now() - end;
		} else {
			this.recordingEnd = end;
			if (first?.programDateTime != null)
				this.streamStart = first.programDateTime;
			this.edgeOffset ??= Date.now() - end;
		}
		this.opts.onChange();
	}

	private onError(hls: Hls, data: ErrorData): void {
		if (!data.fatal || hls !== this.hls) return;
		log.warn(`kick player: ${this.mode} ${data.type} ${data.details}`);

		if (data.type === Hls.ErrorTypes.MEDIA_ERROR) this.recoverMedia(hls);
		else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
			const status = data.response?.code ?? 0;
			if (this.mode === "dvr" && status >= 400 && status < 500)
				this.dropRecording();
			else this.scheduleRetry(hls);
		} else this.fail();
	}

	private recoverMedia(hls: Hls): void {
		const now = Date.now();
		this.mediaRecoveries = this.mediaRecoveries.filter(
			(t) => now - t < MEDIA_RECOVERY_WINDOW_MS,
		);
		if (this.mediaRecoveries.length >= MAX_MEDIA_RECOVERIES) {
			this.fail();
			return;
		}
		this.mediaRecoveries.push(now);
		// Recovering re-attaches the video, which pauses it and resets its speed.
		const { paused } = this.video;
		this.setCorrection(0);
		hls.recoverMediaError();
		if (!paused) this.play();
	}

	/** The recording is gone from the server: go back to the live feed. */
	private dropRecording(): void {
		this.recordingUrl = null;
		if (this.isLive) this.load("live", null);
		else this.fail();
	}

	/** Tries again after a fatal network error: at once, then less and less often. */
	private scheduleRetry(hls: Hls): void {
		const attempt = this.networkRetries++;
		if (attempt >= RETRIES_BEFORE_NOTICE)
			this.error = "Can't load the stream. Retrying…";
		const delay =
			attempt === 0 ? 0 : Math.min(NETWORK_RETRY_MAX_MS, 1000 * 2 ** attempt);
		window.clearTimeout(this.retryTimer);
		this.retryTimer = window.setTimeout(() => void this.retry(hls), delay);
		this.opts.onChange();
	}

	private async retry(hls: Hls): Promise<void> {
		const date = this.positionDate() ?? this.resumeDate;
		if (this.mode === "dvr") {
			// hls.js can only resume loading once it has the manifest.
			if (hls.levels.length) hls.startLoad();
			else this.load("dvr", date);
			return;
		}

		// The live playlist is signed and expires; ask Kick for a fresh one.
		let url: string | null;
		try {
			url = await this.opts.refreshLiveUrl();
		} catch (err) {
			log.debug("kick player: couldn't refresh the live playlist", err);
			if (hls === this.hls) this.scheduleRetry(hls);
			return;
		}
		if (hls !== this.hls) return;
		if (url) {
			this.liveUrl = url;
			this.load("live", this.followLive ? null : date);
		} else if (this.recordingUrl) {
			this.load("dvr", date);
		} else {
			this.fail();
		}
	}

	private fail(): void {
		this.networkRetries = 0;
		this.error = "Playback failed";
		this.destroyHls();
		this.opts.onChange();
	}

	/**
	 * Picks the level. On the live feed, Auto can't rely on hls.js's bandwidth estimate: segments
	 * still being produced take their full duration to download however fast the connection is.
	 * There, Auto picks by player size and steps down only after stalls.
	 */
	private applyQuality(): void {
		const hls = this.hls;
		if (!hls?.levels.length) return;
		if (this.qualityPref !== AUTO) {
			const index = pickQuality(this.qualities(), this.qualityPref);
			if (index >= 0 && (hls.autoLevelEnabled || hls.currentLevel !== index))
				hls.currentLevel = index;
			return;
		}
		if (this.mode === "dvr") {
			if (!hls.autoLevelEnabled) hls.currentLevel = -1;
			return;
		}
		const index = this.liveAutoLevel(hls);
		if (index >= 0 && hls.currentLevel !== index) hls.currentLevel = index;
	}

	private liveAutoLevel(hls: Hls): number {
		const heights = hls.levels.map((l) =>
			this.liveAutoCap === null || l.height <= this.liveAutoCap ? l.height : 0,
		);
		const playerHeight = this.video.clientHeight * window.devicePixelRatio;
		return pickLevelForHeight(heights, playerHeight || Infinity);
	}

	/**
	 * Moves Auto on the live feed up when the player has grown or the stall cap was raised. It
	 * doesn't move down when the player shrinks: the connection has already proven it can keep up,
	 * and every switch risks a stall.
	 */
	private raiseAutoQuality(): void {
		const hls = this.hls;
		if (!hls || this.mode !== "live" || this.qualityPref !== AUTO) return;
		const index = this.liveAutoLevel(hls);
		const target = hls.levels[index]?.height ?? 0;
		const current = hls.levels[hls.loadLevel]?.height ?? Infinity;
		// Unlike nextLevel, this plays out what's buffered instead of dropping it, which would stall.
		if (target > current) hls.loadLevel = index;
	}

	/** Lifts the stall cap one quality at a time once playback has been smooth for long enough. */
	private relaxStallCap(now: number): void {
		const cap = this.liveAutoCap;
		if (cap === null || now < this.raiseCapAt) return;
		const higher = (this.hls?.levels ?? [])
			.map((l) => l.height)
			.filter((h) => h > cap);
		const next = Math.min(...higher);
		this.liveAutoCap = next < Math.max(...higher) ? next : null;
		this.capHold = Math.min(STALL_CAP_HOLD_MAX_MS, this.capHold * 2);
		this.raiseCapAt = now + this.capHold;
		this.raiseAutoQuality();
	}

	private readonly onWaiting = (): void => {
		const hls = this.hls;
		if (
			!hls ||
			this.mode !== "live" ||
			this.video.seeking ||
			Date.now() - this.loadedAt < STARTUP_GRACE_MS
		)
			return;
		const now = Date.now();
		this.raiseCapAt = now + this.capHold;

		// First suspect a buffer that's too thin for the CDN's bursts: hold more of it.
		if (this.lowLatency && this.safety < SAFETY_MAX_S) {
			this.safety = Math.min(SAFETY_MAX_S, this.safety + SAFETY_STEP_S);
			this.liveTarget = Math.min(
				LIVE_TARGET_MAX_S,
				this.liveTarget + SAFETY_STEP_S,
			);
			this.lastStallAt = now;
			log.debug(`kick player: stalled, safety buffer ${this.safety}s`);
			return;
		}
		this.lastStallAt = now;

		if (this.qualityPref !== AUTO) return;
		this.stalls = this.stalls.filter((t) => now - t < STALL_WINDOW_MS);
		this.stalls.push(now);
		if (this.stalls.length < STALLS_TO_DOWNGRADE) return;

		const current = hls.levels[hls.currentLevel]?.height ?? Infinity;
		const lower = hls.levels
			.map((l, i) => ({ h: l.height, i }))
			.filter((l) => l.h < current)
			.sort((a, b) => b.h - a.h)[0];
		if (!lower) return;
		log.debug(`kick player: stalling, stepping down to ${lower.h}p`);
		this.stalls = [];
		this.liveAutoCap = lower.h;
		hls.nextLevel = lower.i;
	};

	private readonly onPause = (): void => {
		// A paused viewer has chosen to fall behind; don't drag them back on resume.
		// (Ignore the pause that swapping sources can cause.)
		const now = Date.now();
		if (!this.hls || now - this.loadedAt <= 1000) return;
		if (this.followLive) this.refollowUntil = now + BRIEF_PAUSE_MS;
		this.followLive = false;
	};

	private readonly onPlay = (): void => {
		if (Date.now() < this.refollowUntil) this.followLive = true;
		this.refollowUntil = 0;
	};

	// ── helpers ─────────────────────────────────────────────────────────────

	private liveTargetDate(): number {
		return this.clock.now() - this.liveTarget * 1000;
	}

	private segments(): Segment[] {
		return (this.hls?.latestLevelDetails?.fragments ?? []).map((f) => ({
			start: f.start,
			duration: f.duration,
			date: f.programDateTime,
		}));
	}

	/** Server-clock ms on screen. Unknown until a frame is shown: hls.js would report the playlist's start. */
	private positionDate(): number | null {
		if (this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return null;
		return this.hls?.playingDate?.getTime() ?? null;
	}

	private edgeDate(): number | null {
		if (this.isLive) {
			if (this.clock.synced) return this.liveTargetDate();
			if (this.edgeOffset !== null) return Date.now() - this.edgeOffset;
		}
		return this.recordingEnd;
	}

	private bufferAhead(): number {
		const { buffered, currentTime } = this.video;
		for (let i = 0; i < buffered.length; i++) {
			if (buffered.start(i) <= currentTime && currentTime <= buffered.end(i))
				return buffered.end(i) - currentTime;
		}
		return 0;
	}

	/** Samples the delivery delay and derives the live target from it (see LIVE_TARGET_INITIAL_S). */
	private updateLiveTarget(latency: number | null, now: number): void {
		if (
			this.safety > SAFETY_MIN_S &&
			now - this.lastStallAt > SAFETY_RELAX_MS
		) {
			this.safety = Math.max(SAFETY_MIN_S, this.safety - SAFETY_STEP_S);
			this.lastStallAt = now;
		}
		// Off the live position, the buffer ahead may end at a gap rather than at the newest frame.
		// Mid-seek, the buffer around the new position isn't known yet.
		if (
			!this.followLive ||
			!this.lowLatency ||
			latency === null ||
			this.video.seeking
		)
			return;
		this.deliveryDelay.push(now, latency - this.bufferAhead());
		const worst = this.deliveryDelay.max();
		if (worst === null || !this.deliveryDelay.full(now)) return;
		this.liveTarget = Math.min(
			LIVE_TARGET_MAX_S,
			Math.max(LIVE_TARGET_MIN_S, worst + this.safety),
		);
	}

	/** Holds the live latency at its target by nudging the speed, or jumping when far off. */
	private controlLatency(): void {
		const now = Date.now();
		const latency = this.latency();
		this.relaxStallCap(now);
		this.updateLiveTarget(latency, now);
		const error = latency === null ? Infinity : latency - this.liveTarget;
		if (now - this.lastDebugAt > 5000) {
			this.lastDebugAt = now;
			const s = (v: number | null) => v?.toFixed(2) ?? "-";
			log.debug(
				`kick player: latency ${s(latency)} target ${s(this.liveTarget)}` +
					` (worst delay ${s(this.deliveryDelay.max())} + safety ${s(this.safety)},` +
					` measured ${this.deliveryDelay.full(now)})` +
					` ahead ${s(this.bufferAhead())} rate ${this.video.playbackRate}`,
			);
		}

		if (this.userRate !== 1) {
			// Can't play faster than the stream is produced: back to normal on reaching live.
			if (this.userRate > 1 && (error <= 0.3 || this.bufferAhead() < 1)) {
				this.setRate(1);
				this.followLive = true;
			}
			return;
		}
		if (!this.followLive || !this.lowLatency || latency === null) {
			this.setCorrection(0);
			return;
		}

		const ahead = this.bufferAhead();
		if (error > JUMP_THRESHOLD_S && ahead > error + 0.5) {
			this.setCorrection(0);
			this.video.currentTime += error;
			return;
		}

		let next = this.correcting;
		if (next === 1 && (error <= CORRECTION_DONE_S || ahead < BUFFER_FLOOR_S))
			next = 0;
		else if (next === -1 && error >= -CORRECTION_DONE_S) next = 0;
		else if (
			next === 0 &&
			now - this.correctionEndedAt > CORRECTION_COOLDOWN_MS
		) {
			// The buffer must hold the gap; until the target is measured it may be out of reach.
			if (error > CORRECTION_START_S && ahead - error >= this.safety) next = 1;
			else if (error < -CORRECTION_START_S) next = -1;
		}
		this.setCorrection(next);
	}

	/** Applies a latency correction; only touches the speed when the correction changes. */
	private setCorrection(next: -1 | 0 | 1): void {
		if (next === this.correcting) return;
		if (next === 0) this.correctionEndedAt = Date.now();
		this.correcting = next;
		this.video.preservesPitch = next === 0;
		this.video.playbackRate =
			next === 1 ? CATCH_UP_RATE : next === -1 ? SLOW_DOWN_RATE : this.userRate;
	}

	/** Runs the latency controller and switches sources at the live window's edges. */
	private tick(): void {
		if (!this.hls) return;
		const pos = this.positionDate();
		if (pos !== null) this.resumeDate = pos;
		const settled = Date.now() - this.loadedAt > STARTUP_GRACE_MS;

		if (pos !== null && settled && this.mode === "live" && this.recordingUrl) {
			const oldest = this.segments()[0]?.date;
			if (oldest != null && pos < oldest + LIVE_LEAVE_MARGIN_MS) {
				this.load("dvr", pos);
				return;
			}
		}

		if (
			pos !== null &&
			settled &&
			this.mode === "dvr" &&
			this.isLive &&
			!this.video.paused &&
			this.userRate >= 1 &&
			this.recordingEnd !== null &&
			pos > this.recordingEnd - DVR_CATCHUP_MARGIN_MS
		) {
			this.load("live", pos);
			return;
		}

		if (this.mode === "live" && !this.video.paused) this.controlLatency();
		this.opts.onChange();
	}
}
