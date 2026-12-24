import type { ErrorData, LevelDetails, LoadPolicy } from "hls.js";
import Hls from "hls.js";
import { log } from "../../lib/log";
import { gmGetText } from "../../lib/request";
import { ServerClock } from "./clock";
import { createPlaylistLoader, type RequestTiming } from "./loader";
import { MaxWindow } from "./max-window";
import {
	firstVariant,
	isEnded,
	isMediaPlaylist,
	nearEnd,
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
/**
 * Far enough that a slow feed never ends up below its own delivery delay. Where the feed itself is
 * late, the limit is FEED_DELAY_ROOM_S more than that: Kick lists some channels' segments 20 s
 * after their dates, and a target ahead of everything there is to play can't be caught up with.
 */
const LIVE_TARGET_MAX_S = 10;
const FEED_DELAY_ROOM_S = 6;
/** Long enough to span the gaps of an upload that arrives in bursts, which look late just before one. */
const FEED_DELAY_WINDOW_MS = 20_000;
const FEED_DELAY_MAX_GAP_MS = 30_000;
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
/** With less than this buffered, playback has run dry. */
const BUFFER_DRY_S = 0.1;
/** Playing this long in between makes it another time. */
const DRY_APART_MS = 3_000;
/** A target this far behind playback is left over from before a jump ahead. */
const TARGET_STALE_S = 2;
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
/**
 * Playing this close to the target is following live, whatever came before: from here the gap usually
 * closes without a jump. Otherwise a moment's pause would make every later interruption add to the
 * delay.
 */
const REFOLLOW_S = JUMP_THRESHOLD_S;
/**
 * Following live, skip finished segments when more than this many seconds of them, and more than two,
 * aren't loaded. A connection that's only just fast enough would take minutes to load them all, and
 * catching up needs them buffered. If playback has run dry, less is enough (see `skipMissing`).
 */
const SKIP_MISSING_S = 8;
/** Go on in the segment that plays this far before the end of what's finished, so it loads at full speed. */
const SKIP_TO_S = 2;
/**
 * And this far into it: whole segments get loaded, but hls.js only drops a request that hangs once the
 * position is more than 0.25 s past its segment.
 */
const SKIP_INTO_S = 0.3;
/** Give the connection this long to get going again before skipping more. */
const SKIP_COOLDOWN_MS = 20_000;
/**
 * Kick's live playlist lists about the last 30 seconds. The recording has everything, but it grows
 * in steps: its end is anywhere from 2 to 40 seconds behind live. So a position that has just left
 * the live playlist may not be in the recording yet, and is best played from what's buffered.
 *
 * A position this close to the oldest live segment counts as leaving the live playlist.
 */
const LIVE_LEAVE_MARGIN_MS = 6_000;
/** Then change to the recording once less than this is buffered: when it runs out, hls.js jumps to live. */
const LIVE_LEAVE_BUFFER_S = 6;
/** Or once this far behind live, where the recording is sure to have the position. */
const RECORDING_MAX_LAG_MS = 45_000;
/** Starting on the live feed any closer to its oldest segment risks losing it before it has loaded. */
const LIVE_MIN_START_OFFSET_MS = 8_000;
/** Moving there from the recording needs more: how far back live goes is an estimate by then. */
const LIVE_RETURN_OFFSET_MS = 12_000;
/** Loading a position again within the same live session, for example in another quality, takes less. */
const LIVE_RELOAD_MARGIN_MS = 3_000;
/** This close to the recording's end, go back to live or wait for more (see `shouldReturnToLive`). */
const DVR_CATCHUP_MARGIN_MS = 4_000;
/** A recording that ends further behind live than this has stopped growing. */
const RECORDING_STALLED_MS = 60_000;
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
/**
 * hls.js's own values for loading segments, except that it also retries requests that got no answer
 * (status 0). hls.js takes those for blocked by the browser and skips the segment, but here the
 * connection was lost, often for less time than the buffer lasts.
 */
const segmentLoadPolicy = (
	maxNumRetry: number,
	maxRetryDelayMs: number,
): LoadPolicy => ({
	default: {
		maxTimeToFirstByteMs: 10_000,
		maxLoadTimeMs: 120_000,
		timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
		errorRetry: {
			maxNumRetry,
			retryDelayMs: 1000,
			maxRetryDelayMs,
			shouldRetry: (_config, count, _isTimeout, response, retry) =>
				retry || (response?.code === 0 && count < maxNumRetry),
		},
	},
});
const RECORDING_LOAD_POLICY = segmentLoadPolicy(6, 8000);
/**
 * The live feed can't wait that long: the delay doubles with every failure so far, in any quality,
 * and seeking doesn't cut it short. More tries make up for it.
 */
const LIVE_LOAD_POLICY = segmentLoadPolicy(15, 2000);
/**
 * hls.js skips a segment that keeps failing. That's right for a single broken one, but this many in
 * a row mean that the connection is gone.
 */
const SKIPS_BEFORE_RETRY = 2;
/**
 * When the live feed ended but the stream didn't: how often to look for the feed it goes on in. Not
 * at once, because the playlists of the other qualities can take a moment to end as well.
 */
const FEED_CHECK_MS = 10_000;
/** Tell the viewer once this many retries in a row have failed. */
const RETRIES_BEFORE_NOTICE = 3;
/**
 * After hls.js has given up the chosen quality over an error, go back to it at most this often. Four
 * times less often whenever that didn't last, because trying one that hangs freezes the picture.
 */
const LEVEL_RETRY_MS = 60_000;
const LEVEL_RETRY_MAX_MS = 1_800_000;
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
	/** Server-clock ms playing or being loaded, if known. */
	position: number | null;
}

/** Whether the live feed at `url` has something to play and hasn't ended. Rejects when it isn't there. */
async function isOnAir(url: string): Promise<boolean> {
	const variant = firstVariant(await gmGetText(url));
	if (!variant) return false;
	const playlist = await gmGetText(new URL(variant, url).href);
	return !isEnded(playlist) && parseSegments(playlist).length > 0;
}

/**
 * Videos that have played with sound. Chrome pauses muted ones in background tabs, but none of these
 * any more, so whoever pauses one there is the viewer, with a media key for example.
 */
const heard = new WeakSet<HTMLVideoElement>();

export class KickEngine {
	mode: Mode = "live";
	/** Set when the browser refused autoplay with sound and playback started muted instead. */
	autoMuted = false;
	/**
	 * Whether the viewer pressed pause, so that a new stream should wait for them too. `pausedByViewer`
	 * doesn't tell: a recording that takes over from an ended feed is paused as well, for example.
	 */
	keepPaused = false;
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
	/** The same for the oldest live segment, as of the last live playlist. */
	private oldestLiveOffset: number | null = null;
	private recordingEnd: number | null = null;
	/** The recording stopped growing, as of its last playlist. */
	private recordingStalled = false;
	/** The current live session plays segments still being produced (see `expandPrefetch`). */
	private lowLatency = false;
	/** Keep latency at the target. Off once the viewer pauses or seeks back on their own. */
	private followLive = false;
	/** Resuming before this time (ms) goes back to following live (see BRIEF_PAUSE_MS). */
	private refollowUntil = 0;
	private liveTarget = LIVE_TARGET_INITIAL_S;
	/** Server-clock ms where the live feed's newest finished segment ends, by the feed's own dates. */
	private feedEnd: number | null = null;
	/** Seconds from then until the playlist that listed it, over the recent window. */
	private readonly feedDelay = new MaxWindow(
		FEED_DELAY_WINDOW_MS,
		FEED_DELAY_MAX_GAP_MS,
	);
	/** When segments that hadn't loaded were last skipped (see `skipMissing`). */
	private skippedAt = 0;
	/** Seconds between the server clock and the newest buffered frame, over the recent window. */
	private readonly deliveryDelay = new MaxWindow(
		DELAY_WINDOW_MS,
		DELAY_MAX_GAP_MS,
	);
	/** When playback was last dry, and whether it had been shortly before that time as well. */
	private dryAt = 0;
	private dryAgain = false;
	private safety = SAFETY_MIN_S;
	private lastStallAt = 0;
	/** Current latency correction: speeding up (1), slowing down (-1) or none (0). */
	private correcting: -1 | 0 | 1 = 0;
	private correctionEndedAt = 0;
	private lastDebugAt = 0;
	private pendingStart: number | null = null;
	/** `pendingStart` still has to go into the next playlist (see `rewrite`). */
	private awaitingStart = false;
	/** Segments of the recording that hls.js skipped in a row. This session won't load them again. */
	private skipped = 0;
	/** Server-clock ms last playing or asked for: stands in for the position until a frame is shown. */
	private resumeDate: number | null = null;
	/** Paused by the browser because the tab is in the background and the video muted. */
	private pausedByBrowser = false;
	/**
	 * `pausedByViewer` as of the last tick, pause or play. Re-attaching or removing the source pauses
	 * the video without an event.
	 */
	private wasPaused = false;
	private loadedAt = 0;
	private seekedAt = 0;
	/** Timeline position being sought that the live playlist no longer lists (see `finishBufferedSeek`). */
	private bufferedSeek: number | null = null;
	/** In the recording only because Kick had no live feed to offer: go back to live once it does. */
	private wantsLive = false;
	private stalls: number[] = [];
	/** Auto quality cap on the live feed after repeated stalls. */
	private liveAutoCap: number | null = null;
	/** When to raise the cap, and how long to wait for that after a stall. */
	private raiseCapAt = 0;
	private capHold = STALL_CAP_HOLD_MS;
	private session = 0;
	private networkRetries = 0;
	private retryTimer = 0;
	/** When (ms) to look for the next live feed (see `awaitingFeed`): 0 if not planned, Infinity meanwhile. */
	private feedCheckAt = 0;
	/** Times (ms) of recent media error recoveries. */
	private mediaRecoveries: number[] = [];
	/** When hls.js last recovered from one by itself. */
	private lastResetAt = 0;
	/** The chosen quality kept failing to decode, so hls.js picks. */
	private levelBroken = false;
	/** When the quality was last taken back from hls.js (see `keepLevel`). */
	private levelKeptAt = 0;
	private levelWait = LEVEL_RETRY_MS;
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
		document.addEventListener("visibilitychange", this.onVisibilityChange);
		this.resizeObserver = new ResizeObserver(() => {
			window.clearTimeout(this.resizeTimer);
			this.resizeTimer = window.setTimeout(
				() => this.raiseAutoQuality(),
				RESIZE_SETTLE_MS,
			);
		});
		this.resizeObserver.observe(this.video);
	}

	start(paused = false): void {
		this.wasPaused = this.keepPaused = paused;
		this.load("live", null, paused);
	}

	destroy(): void {
		this.destroyed = true;
		window.clearInterval(this.timer);
		window.clearTimeout(this.resizeTimer);
		this.resizeObserver.disconnect();
		this.video.removeEventListener("waiting", this.onWaiting);
		this.video.removeEventListener("pause", this.onPause);
		this.video.removeEventListener("play", this.onPlay);
		document.removeEventListener("visibilitychange", this.onVisibilityChange);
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

	/** Call regularly while the stream is live: that also restarts playback after it failed. */
	setLive(isLive: boolean): void {
		if (isLive === this.isLive && !(isLive && (this.wantsLive || !this.hls)))
			return;
		const date = this.wantedDate();
		this.isLive = isLive;
		if (!isLive) {
			if (this.mode === "live" && this.recordingUrl) this.replaceLive(date);
		} else if (this.wantsLive) {
			// Only set while the viewer hasn't paused.
			this.load("live", null, false);
		} else if (!this.hls) {
			this.restart(this.pausedByViewer);
		} else if (this.mode === "dvr" && this.playlistEnded) {
			// The stream hadn't ended after all, but hls.js doesn't refresh a recording that was complete.
			this.load("dvr", date, this.pausedByViewer);
		}
		this.opts.onChange();
	}

	/**
	 * Call when the streamer has started a new stream. All of a channel's streams are at the same
	 * address, so the live feed may be the new one's already: when it has loaded something from after
	 * the start. Then this goes on with that and returns true. Otherwise the new stream needs an
	 * engine of its own.
	 */
	continueAs(startTime: number | null): boolean {
		const pos = this.positionDate();
		if (
			this.mode !== "live" ||
			startTime === null ||
			pos === null ||
			pos + this.bufferAhead() * 1000 <= startTime
		)
			return false;
		this.isLive = true;
		this.streamStart = startTime;
		this.recordingUrl = null;
		this.recordingEnd = null;
		this.recordingStalled = false;
		// Stalls may have been the last stream's fault.
		this.liveAutoCap = null;
		this.capHold = STALL_CAP_HOLD_MS;
		this.raiseAutoQuality();
		return true;
	}

	// ── timeline ────────────────────────────────────────────────────────────

	timeline(): Timeline | null {
		const end = this.edgeDate();
		if (this.streamStart === null || end === null) return null;
		return { start: this.streamStart, end, position: this.wantedDate() };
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
		const pos = this.wantedDate();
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
		this.wantsLive = false;
		this.bufferedSeek = null;
		this.seekedAt = Date.now();
		this.resumeDate = date;

		const segments = this.segments();
		if (!segments.length) this.seekWhileLoading(date);
		else if (this.mode === "live") this.seekInLive(segments, date);
		else this.seekInRecording(segments, date);
	}

	/** Without a playlist yet, or after giving up: (re)starts at `date`. */
	private seekWhileLoading(date: number, paused?: boolean): void {
		const mode =
			!this.recordingUrl ||
			(this.isLive && this.liveHas(date) && !this.surelyRecorded(date))
				? "live"
				: "dvr";
		if (this.hls && this.awaitingStart && this.mode === mode)
			this.pendingStart = date;
		else this.load(mode, date, paused);
	}

	private seekInLive(segments: Segment[], date: number): void {
		const first = segments[0];
		let t: number | null = null;
		if (!this.expiring(date)) {
			t = timeForDate(segments, date, true);
		} else if (first?.date != null && !this.surelyRecorded(date)) {
			const buffered = first.start + (date - first.date) / 1000;
			if (this.bufferAhead(buffered) >= LIVE_LEAVE_BUFFER_S)
				t = this.bufferedSeek = buffered;
		}
		if (t !== null) this.video.currentTime = t;
		else this.load("dvr", date);
	}

	private seekInRecording(segments: Segment[], date: number): void {
		this.pendingStart = date;
		const t = timeForDate(segments, date, true);
		if (t !== null) {
			// Until something has loaded, browsers take 0 as no position at all.
			this.video.currentTime = Math.max(t, 0.001);
			return;
		}
		if (this.isLive && this.liveHas(date)) {
			this.load("live", date);
			return;
		}
		// Too new for the recording and too old for live: wait for it at the recording's end. From
		// there, skipping ahead goes on to live.
		const end = nearEnd(segments);
		const pos = this.positionDate();
		// Browsers round the time they're given.
		if (end !== null && end > this.video.currentTime + 0.1)
			this.video.currentTime = end;
		else if (this.isLive && pos !== null && date > pos) this.load("live", date);
	}

	seekBy(seconds: number): void {
		const pos = this.wantedDate();
		if (pos !== null) this.seekToDate(pos + seconds * 1000);
	}

	goLive(): void {
		if (!this.isLive) return;
		this.wasPaused = false;
		if (this.mode === "live" && this.hls) {
			this.followLive = true;
			this.resumeDate = this.edgeDate();
			this.pendingStart = null;
			this.bufferedSeek = null;
			if (this.playlistEnded) {
				void this.findFeed();
				// Playing a video that has ended would start it over.
				if (this.video.ended) return;
			} else {
				const target = this.lowLatency
					? timeForDate(this.segments(), this.liveTargetDate())
					: this.hls.liveSyncPosition;
				// Closer to live than the target already: going back would only add to the delay.
				const closer =
					this.lowLatency && this.video.currentTime > (target ?? 0);
				if (target != null && !closer) this.video.currentTime = target;
			}
		} else {
			this.load("live", null);
		}
		if (this.video.paused) this.play();
	}

	// ── playback ────────────────────────────────────────────────────────────

	play(): void {
		if (!this.hls) {
			this.restart();
			return;
		}
		const atEnd = this.playlistEnded && this.video.ended;
		if (this.isLive && this.mode === "live" && atEnd) {
			this.goLive();
			return;
		}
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
		if (rate < 1) this.followLive = this.wantsLive = false;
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
		this.lastResetAt = this.levelKeptAt = 0;
		this.levelBroken = false;
		this.applyQuality();
		this.opts.onChange();
	}

	// ── sources ─────────────────────────────────────────────────────────────

	private load(
		mode: Mode,
		startDate: number | null,
		paused = this.hls ? this.video.paused : this.wasPaused,
	): void {
		const url = mode === "live" ? this.liveUrl : this.recordingUrl;
		if (!url || this.destroyed) return;
		this.destroyHls();
		// Browsers keep a position set before anything had loaded, and apply it to the next source.
		this.video.currentTime = 0;
		const session = ++this.session;
		this.mode = mode;
		this.pendingStart = startDate;
		this.awaitingStart = true;
		this.skipped = 0;
		this.resumeDate = startDate;
		this.lowLatency = false;
		// A requested position is where the viewer wants to be, not a delay to catch up on.
		this.followLive = mode === "live" && startDate === null;
		this.refollowUntil = 0;
		if (mode === "live") this.wantsLive = false;
		this.bufferedSeek = null;
		// While retrying, the notice stays up until something plays.
		if (this.networkRetries === 0) this.error = null;
		this.loadedAt = Date.now();
		this.feedCheckAt = 0;
		this.stalls = [];
		// A new session can be served from elsewhere: measure its delivery afresh.
		this.deliveryDelay.clear();
		this.liveTarget = Math.min(LIVE_TARGET_MAX_S, this.liveTarget);
		this.levelBroken = false;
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
			fragLoadPolicy:
				mode === "live" ? LIVE_LOAD_POLICY : RECORDING_LOAD_POLICY,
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
			this.awaitingStart = false;
			this.skipped = 0;
			this.keepLevel(hls);
		});
		hls.on(Hls.Events.ERROR, (_e, data) => this.onError(hls, data));
		hls.loadSource(url);
		hls.attachMedia(this.video);
		if (!paused) this.play();
		this.opts.onChange();
	}

	/** Plays the recording because there's no live feed, for as long as that lasts. */
	private replaceLive(date: number | null): void {
		// Pausing before the first live playlist has arrived doesn't end following.
		const following =
			this.followLive && (!this.pausedByViewer || this.pausedByBrowser);
		this.load("dvr", date);
		this.wantsLive = following;
	}

	/** After giving up: tries again where playback was. */
	private restart(paused = false): void {
		const date = this.resumeDate;
		if (this.followLive || date === null)
			this.load(this.recordingUrl ? this.mode : "live", null, paused);
		else this.seekWhileLoading(date, paused);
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
		const complete = live ? isEnded(text) : !this.isLive;
		// Low latency needs the server clock to place the start position.
		if (live && serverTimeOf(text) !== null && this.clock.synced)
			this.lowLatency = true;
		if (live) this.measureFeed(text);

		let startDate: number | null = null;
		if (this.awaitingStart) {
			// While the recording's first segment fails, hls.js reads the start again from whichever
			// playlist it has by then. So all of them need it until something is buffered.
			if (live) this.awaitingStart = false;
			startDate = this.pendingStart;
			if (live) startDate = this.liveStartDate(text, startDate);
			// Without a start, hls.js would play a complete playlist from the beginning.
			if (complete) startDate ??= Infinity;
		}
		return rewritePlaylist(text, {
			stripEndlist: !live && this.isLive,
			expandPrefetch: live && this.lowLatency,
			startDate,
			clampEnd: !live || complete,
		});
	}

	private measureFeed(text: string): void {
		const newest = parseSegments(text).at(-1);
		if (newest?.date == null) return;
		this.feedEnd = newest.date + newest.duration * 1000;
		this.feedDelay.push(Date.now(), (this.clock.now() - this.feedEnd) / 1000);
	}

	/** Where to start on the live feed: at the requested date if it's safe, else as near as possible. */
	private liveStartDate(text: string, requested: number | null): number | null {
		const oldest = parseSegments(text)[0]?.date ?? null;
		let date = requested;
		if (date !== null && oldest !== null)
			date = Math.max(date, oldest + LIVE_MIN_START_OFFSET_MS);
		// Without the server clock, hls.js picks the live position.
		if (this.lowLatency) {
			const target = this.liveTargetDate();
			if (date === null || oldest === null || date >= target) {
				date = target;
				this.followLive = true;
			}
		}
		this.resumeDate = date;
		return date;
	}

	private onLevelLoaded(details: LevelDetails): void {
		const first = details.fragments[0];
		const last = details.fragments.at(-1);
		if (last?.programDateTime == null) return;
		const end = last.programDateTime + last.duration * 1000;

		if (this.mode === "live") {
			this.edgeOffset = Date.now() - end;
			if (first?.programDateTime != null)
				this.oldestLiveOffset = Date.now() - first.programDateTime;
			this.finishBufferedSeek();
		} else {
			this.recordingEnd = end;
			if (first?.programDateTime != null)
				this.streamStart = first.programDateTime;
			this.edgeOffset ??= Date.now() - end;
			const edge = this.edgeDate();
			this.recordingStalled =
				edge !== null && edge - end > RECORDING_STALLED_MS;
		}
		this.opts.onChange();
	}

	/**
	 * When a playlist arrives during a seek to a position it no longer lists, hls.js has just jumped
	 * to live, even though the position is buffered. Goes back there.
	 */
	private finishBufferedSeek(): void {
		const target = this.bufferedSeek;
		this.bufferedSeek = null;
		if (target === null || !this.video.seeking) return;
		if (Math.abs(this.video.currentTime - target) > 1)
			this.video.currentTime = target;
	}

	private onError(hls: Hls, data: ErrorData): void {
		if (hls !== this.hls) return;
		const status = data.response?.code ?? 0;
		const refused = status >= 400 && status < 500;
		if (!refused && this.connectionLost(data)) {
			// As hls.js does after a fatal error. Otherwise it would skip one segment after another.
			hls.stopLoad();
		} else if (!data.fatal) {
			if (data.details === Hls.ErrorDetails.MEDIA_SOURCE_REQUIRES_RESET)
				this.onMediaReset();
			return;
		}
		log.warn(`kick player: ${this.mode} ${data.type} ${data.details}`);

		if (data.type === Hls.ErrorTypes.MEDIA_ERROR) this.recoverMedia(hls);
		else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
			if (this.mode === "dvr" && refused) this.dropRecording();
			else this.scheduleRetry(hls);
		} else this.fail();
	}

	/**
	 * Whether hls.js has now skipped several of the recording's segments in a row. To hls.js that
	 * isn't fatal, because it takes the recording for a live stream (see `stripEndlist`).
	 */
	private connectionLost(data: ErrorData): boolean {
		if (
			this.mode !== "dvr" ||
			data.type !== Hls.ErrorTypes.NETWORK_ERROR ||
			!data.frag?.gap
		)
			return false;
		return ++this.skipped >= SKIPS_BEFORE_RETRY;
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
		// Recovering re-attaches the video, which drops what's buffered, pauses it and resets its speed.
		if (this.leaveLiveIfExpiring()) return;
		const { paused } = this.video;
		this.setCorrection(0);
		hls.recoverMediaError();
		if (!paused) this.play();
	}

	/**
	 * After a decoding error, hls.js has just re-attached the video. That dropped what was buffered and
	 * reset the speed. Unless the viewer had paused, hls.js also resumes playback.
	 */
	private onMediaReset(): void {
		if (this.leaveLiveIfExpiring(this.resumeDate, this.wasPaused)) return;
		this.setCorrection(0);
		// hls.js picks the quality itself from here on. Leave it at that if the chosen one keeps failing.
		const now = Date.now();
		this.levelBroken = now - this.lastResetAt <= MEDIA_RECOVERY_WINDOW_MS;
		if (!this.levelBroken) this.applyQuality();
		this.lastResetAt = now;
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
		if (this.mode === "dvr") {
			// hls.js only knows where to resume once something is buffered, and won't load what it skipped.
			if (this.awaitingStart || this.skipped > 0)
				this.load("dvr", this.wantedDate());
			else hls.startLoad();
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
		const date = this.wantedDate();
		if (url) {
			this.liveUrl = url;
			// Refused at once: usually an expired playlist. The position was fine for live a moment ago.
			const refused =
				this.networkRetries <= 1 &&
				!hls.latestLevelDetails &&
				Date.now() - this.loadedAt < STARTUP_GRACE_MS;
			if (this.followLive || date === null)
				this.load("live", null, this.pausedByViewer);
			else if (
				!this.recordingUrl ||
				refused ||
				this.liveHas(date, LIVE_MIN_START_OFFSET_MS)
			)
				this.load("live", date);
			else this.load("dvr", date);
		} else if (this.recordingUrl) {
			this.replaceLive(date);
		} else {
			this.fail();
		}
	}

	/**
	 * Following live, but the live feed has ended. Kick says that the stream hasn't, so it may go on in
	 * another feed, for example once the streamer has reconnected.
	 */
	private get awaitingFeed(): boolean {
		return (
			this.isLive &&
			this.mode === "live" &&
			this.followLive &&
			this.playlistEnded
		);
	}

	/** Looks for the feed that the stream goes on in. The last frame stays on screen until it's there. */
	private async findFeed(): Promise<void> {
		if (this.feedCheckAt === Infinity) return;
		this.feedCheckAt = Infinity;
		const { hls } = this;
		let url: string | null = null;
		try {
			const next = await this.opts.refreshLiveUrl();
			if (next && (await isOnAir(next))) url = next;
		} catch (err) {
			log.debug("kick player: no new live feed yet", err);
		}
		if (hls !== this.hls) return;
		this.feedCheckAt = Date.now() + FEED_CHECK_MS;
		if (!url || !this.awaitingFeed) return;
		this.liveUrl = url;
		// Without new media, the old feed's delivery delay only grew.
		this.liveTarget = LIVE_TARGET_INITIAL_S;
		this.load("live", null, this.pausedByViewer);
	}

	private fail(): void {
		this.networkRetries = 0;
		this.mediaRecoveries = [];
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
				this.switchLevel(hls, index);
			return;
		}
		if (this.mode === "dvr") {
			if (!hls.autoLevelEnabled) hls.currentLevel = -1;
			return;
		}
		const index = this.liveAutoLevel(hls);
		if (index >= 0 && hls.currentLevel !== index) this.switchLevel(hls, index);
	}

	/**
	 * After a single segment that fails, hls.js picks the quality itself from there on. On the live
	 * feed that ends at the lowest one (see `applyQuality`), with whole segments to wait for. Takes
	 * the quality back, unless it can't be decoded (see `onMediaReset`).
	 */
	private keepLevel(hls: Hls): void {
		const now = Date.now();
		if (
			this.mode !== "live" ||
			!hls.autoLevelEnabled ||
			this.levelBroken ||
			now - this.levelKeptAt < this.levelWait
		)
			return;
		const index =
			this.qualityPref === AUTO
				? this.liveAutoLevel(hls)
				: pickQuality(this.qualities(), this.qualityPref);
		if (index < 0) return;
		this.levelWait =
			now - this.levelKeptAt < 2 * this.levelWait
				? Math.min(4 * this.levelWait, LEVEL_RETRY_MAX_MS)
				: LEVEL_RETRY_MS;
		this.levelKeptAt = now;
		// Unlike currentLevel, this plays out what's buffered.
		hls.loadLevel = index;
	}

	/** Changes the quality at once, which drops what's buffered. */
	private switchLevel(hls: Hls, index: number): void {
		if (!this.leaveLiveIfExpiring()) hls.currentLevel = index;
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
				this.liveTargetMax,
				this.liveTarget + SAFETY_STEP_S,
			);
			this.lastStallAt = now;
			log.debug(`kick player: stalled, safety buffer ${this.safety}s`);
			return;
		}
		const again = now - this.lastStallAt < STALL_WINDOW_MS;
		this.lastStallAt = now;

		// Running dry again and again this close to live: there's nothing left to catch up on.
		if (
			again &&
			this.userRate > 1 &&
			(this.latency() ?? Infinity) <= this.liveTargetMax
		) {
			this.setRate(1);
			this.followLive = true;
			return;
		}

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
		// (Ignore the pauses that swapping sources and reaching the end cause.)
		if (!this.hls || !this.pausedByViewer) return;
		this.wasPaused = true;
		// Browsers pause muted videos in background tabs by themselves, except in picture-in-picture.
		this.pausedByBrowser =
			document.hidden &&
			this.video.muted &&
			!heard.has(this.video) &&
			document.pictureInPictureElement !== this.video;
		this.keepPaused = !this.pausedByBrowser;
		if (this.pausedByBrowser) return;
		if (this.followLive || this.wantsLive)
			this.refollowUntil = Date.now() + BRIEF_PAUSE_MS;
		this.followLive = this.wantsLive = false;
	};

	private readonly onPlay = (): void => {
		const following = this.followLive;
		this.wasPaused = this.keepPaused = this.pausedByBrowser = false;
		if (Date.now() < this.refollowUntil) {
			if (this.mode === "live") this.followLive = true;
			else this.wantsLive = true;
		}
		this.refollowUntil = 0;
		// Viewers stop following when they pause. So it was the browser, or autoplay wasn't allowed.
		if (
			this.mode === "live" &&
			following &&
			(this.behindLive() ?? 0) > JUMP_THRESHOLD_S
		)
			this.goLive();
	};

	/** Browsers resume the source that they paused, but it may have been replaced in the meantime. */
	private readonly onVisibilityChange = (): void => {
		if (document.hidden || !this.pausedByBrowser) return;
		this.pausedByBrowser = false;
		if (this.video.paused) this.play();
	};

	// ── helpers ─────────────────────────────────────────────────────────────

	/** Nothing will be added to what's playing: hls.js has stopped refreshing the playlist. */
	private get playlistEnded(): boolean {
		return this.hls?.latestLevelDetails?.live === false;
	}

	/** Browsers also pause at the end and without a source, which isn't the viewer's doing. */
	private get pausedByViewer(): boolean {
		if (!this.hls) return this.wasPaused;
		return this.video.paused && (!this.video.ended || this.wasPaused);
	}

	private get liveTargetMax(): number {
		return Math.max(
			LIVE_TARGET_MAX_S,
			(this.feedDelay.max() ?? 0) + FEED_DELAY_ROOM_S,
		);
	}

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
		if (this.mode === "live") {
			// Counted from the last finished segment: hls.js guesses the dates of the others, seconds off
			// where segments differ in length, and `playingDate` keeps the guess once they're finished.
			const time = this.video.currentTime;
			const segments = this.segments();
			const last = segments.at(-1);
			const end = this.feedEnd ?? Infinity;
			const from = segments
				.filter((s) => s.start <= time && (s.date ?? Infinity) < end - 1)
				.at(-1);
			// (Just after a quality change, the playlist may not go as far as what's buffered.)
			if (from?.date != null && last && time < last.start + last.duration)
				return Math.trunc(from.date + (time - from.start) * 1000);
		}
		return this.hls?.playingDate?.getTime() ?? null;
	}

	/** Server-clock ms on screen or, until that's known, of the position being loaded. */
	private wantedDate(): number | null {
		return (
			this.positionDate() ??
			(this.followLive ? this.edgeDate() : this.resumeDate)
		);
	}

	private edgeDate(): number | null {
		if (this.isLive) {
			if (this.clock.synced) return this.liveTargetDate();
			if (this.edgeOffset !== null) return Date.now() - this.edgeOffset;
		}
		return this.recordingEnd;
	}

	/** Whether the live feed goes back to `date`, with `room` (ms) to spare. */
	private liveHas(date: number, room = 0): boolean {
		return (
			this.oldestLiveOffset === null ||
			date >= Date.now() - this.oldestLiveOffset + room
		);
	}

	/** Whether `date` is far enough behind live for the recording to have it. */
	private surelyRecorded(date: number): boolean {
		const edge = this.edgeDate();
		return edge === null || edge - date > RECORDING_MAX_LAG_MS;
	}

	/** At the end of the recording: whether to go on in the live feed or wait for the recording to grow. */
	private shouldReturnToLive(pos: number): boolean {
		// Waiting beats skipping ahead, except for a viewer who is speeding up to get to live: they'd
		// end up waiting here over and over.
		return (
			this.liveHas(pos, LIVE_RETURN_OFFSET_MS) ||
			this.userRate > 1 ||
			this.recordingStalled
		);
	}

	/** On the live feed: whether to go on in the recording, because live is about to drop `pos`. */
	private shouldLeaveLive(pos: number, now: number): boolean {
		if (this.recordingStalled || !this.expiring(pos)) return false;
		if (this.surelyRecorded(pos)) return true;
		// The recording may not have it yet, so play what's buffered first. That's still filling right
		// after a seek.
		return (
			this.bufferAhead() < LIVE_LEAVE_BUFFER_S &&
			now - this.seekedAt > STARTUP_GRACE_MS
		);
	}

	/** Whether `date` is leaving the live playlist, so that soon only what's buffered still has it. */
	private expiring(date: number): boolean {
		const oldest = this.segments()[0]?.date;
		return (
			this.mode === "live" &&
			this.recordingUrl !== null &&
			oldest != null &&
			date < oldest + LIVE_LEAVE_MARGIN_MS
		);
	}

	/**
	 * Call when what's buffered is dropped: moves to the recording if live can't load the position
	 * again. That depends on how far back live goes by now, not as of its last playlist (`expiring`).
	 */
	private leaveLiveIfExpiring(
		date = this.positionDate(),
		paused?: boolean,
	): boolean {
		if (
			this.mode !== "live" ||
			this.followLive ||
			!this.recordingUrl ||
			this.recordingStalled ||
			date === null ||
			this.liveHas(date, LIVE_RELOAD_MARGIN_MS)
		)
			return false;
		this.load("dvr", date, paused);
		return true;
	}

	private bufferAhead(from = this.video.currentTime): number {
		const { buffered } = this.video;
		for (let i = 0; i < buffered.length; i++) {
			if (buffered.start(i) <= from && from <= buffered.end(i))
				return buffered.end(i) - from;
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
		// Mid-seek, the buffer around the new position isn't known yet. And hls.js can get the date wrong
		// for a moment when the quality changes: no frame is from the future.
		if (
			!this.followLive ||
			!this.lowLatency ||
			latency === null ||
			latency < 0 ||
			this.video.seeking
		)
			return;
		// Once playback has run dry, the gap to the newest frame tells how long it's been, not how late
		// frames arrive. If it keeps happening, that's what to hold to play through the next time.
		const ahead = this.bufferAhead();
		const dry = ahead < BUFFER_DRY_S;
		if (dry) {
			const since = now - this.dryAt;
			if (since > DRY_APART_MS) this.dryAgain = since < DELAY_WINDOW_MS;
			this.dryAt = now;
		}
		if (dry && !this.dryAgain) return;
		this.deliveryDelay.push(now, latency - ahead);
		const needed = (this.deliveryDelay.max() ?? 0) + this.safety;
		if (dry || this.deliveryDelay.full(now))
			this.liveTarget = Math.min(
				this.liveTargetMax,
				Math.max(LIVE_TARGET_MIN_S, needed),
			);
		// Frames can't be later than what was playing then, so playback has jumped ahead since. Kept, the
		// target would make a position well behind this one count as live.
		if (Math.max(this.liveTarget, needed) > latency + TARGET_STALE_S) {
			this.deliveryDelay.clear();
			this.liveTarget = Math.min(
				this.liveTarget,
				Math.max(LIVE_TARGET_INITIAL_S, latency),
			);
		}
	}

	/** Following live, with more missing than can be caught up on soon: goes on where it's worth loading. */
	private skipMissing(now: number): boolean {
		if (
			this.feedEnd === null ||
			this.positionDate() === null ||
			this.playlistEnded ||
			now - this.skippedAt < SKIP_COOLDOWN_MS
		)
			return false;
		// On the player's timeline, which closes up where the dates have a gap.
		const segments = this.segments();
		const end = timeForDate(segments, this.feedEnd - 1);
		if (end === null) return false;
		const duration = Math.max(...segments.map((s) => s.duration));
		const ahead = this.bufferAhead();
		const missing = end - this.video.currentTime - ahead;
		// Run dry, it may be a single request that hangs. Going on past its segment drops it, so what's
		// missing has to reach well beyond that one.
		const limit =
			ahead < BUFFER_DRY_S
				? duration + SKIP_TO_S + 0.5
				: Math.max(SKIP_MISSING_S, 2 * duration);
		if (missing <= limit) return false;
		log.debug(`kick player: skipping ${missing.toFixed(1)}s that didn't load`);
		// Both ends are a moment early, which mustn't pick the segment before.
		const startAt = (time: number) =>
			segments.find((s) => s.start + s.duration > time + 0.1)?.start ?? time;
		// While a segment loads, hls.js may still take it to be as long as the one before it.
		const target =
			Math.max(
				startAt(end - SKIP_TO_S),
				startAt(this.video.currentTime + ahead) + duration,
			) + SKIP_INTO_S;
		this.skippedAt = now;
		this.deliveryDelay.clear();
		this.video.currentTime = target;
		return true;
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
			// Can't play faster than the stream is produced: back to normal on reaching live. Further
			// back, little buffered only means that it's still loading.
			if (
				this.userRate > 1 &&
				this.positionDate() !== null &&
				this.atLiveEdge() &&
				(error <= 0.3 || this.bufferAhead() < 1)
			) {
				this.setRate(1);
				this.followLive = true;
			}
			return;
		}
		if ((this.behindLive() ?? Infinity) <= REFOLLOW_S) this.followLive = true;
		if (this.followLive && this.skipMissing(now)) return;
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
		if (pos !== null) {
			this.resumeDate = pos;
			const { paused, muted, volume } = this.video;
			if (!paused && !muted && volume > 0) heard.add(this.video);
		}
		this.wasPaused = this.pausedByViewer;
		if (!this.video.seeking) this.bufferedSeek = null;
		const now = Date.now();
		const settled = now - this.loadedAt > STARTUP_GRACE_MS;

		// The end of a feed is as close to live as it gets.
		if (this.mode === "live" && this.video.ended && !this.pausedByViewer)
			this.followLive = true;
		if (this.awaitingFeed) {
			this.feedCheckAt ||= now + FEED_CHECK_MS;
			if (now >= this.feedCheckAt) void this.findFeed();
		} else if (
			pos !== null &&
			settled &&
			// Resuming goes to live (see `onPlay`).
			!(this.followLive && this.video.paused && !this.keepPaused) &&
			this.shouldLeaveLive(pos, now)
		) {
			// Someone following live only gets here when the connection hung or the computer slept.
			if (this.followLive && this.userRate >= 1 && !this.video.paused)
				this.goLive();
			else this.load("dvr", pos);
			return;
		}

		if (
			pos !== null &&
			settled &&
			this.mode === "dvr" &&
			this.isLive &&
			!this.video.paused &&
			(this.userRate >= 1 || this.recordingStalled) &&
			this.recordingEnd !== null &&
			pos > this.recordingEnd - DVR_CATCHUP_MARGIN_MS &&
			this.shouldReturnToLive(pos)
		) {
			this.load("live", this.wantsLive ? null : pos);
			return;
		}

		if (this.mode === "live" && !this.video.paused) this.controlLatency();
		this.opts.onChange();
	}
}
