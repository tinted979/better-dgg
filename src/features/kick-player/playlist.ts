/** A media segment. `start` is in seconds on the player's timeline; `date` is wall-clock ms. */
export interface Segment {
	start: number;
	duration: number;
	date: number | null;
}

/** Channel slug from a `https://player.kick.com/<slug>` embed URL. */
export function slugFromKickSrc(src: string): string | null {
	try {
		const url = new URL(src);
		if (url.hostname !== "player.kick.com") return null;
		const slug = url.pathname.split("/").find(Boolean);
		return slug ? decodeURIComponent(slug) : null;
	} catch {
		return null;
	}
}

/**
 * Segments of a media playlist, timed from 0 at the first one (as hls.js does on a first load).
 * Dates carry forward from the last EXT-X-PROGRAM-DATE-TIME.
 */
export function parseSegments(text: string): Segment[] {
	const segments: Segment[] = [];
	let start = 0;
	let duration: number | null = null;
	let nextDate: number | null = null;

	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
			const date = Date.parse(line.slice("#EXT-X-PROGRAM-DATE-TIME:".length));
			if (Number.isFinite(date)) nextDate = date;
		} else if (line.startsWith("#EXTINF:")) {
			duration = Number.parseFloat(line.slice("#EXTINF:".length));
		} else if (!line.startsWith("#") && duration !== null) {
			const prev = segments.at(-1);
			const date =
				nextDate ??
				(prev?.date != null ? prev.date + prev.duration * 1000 : null);
			segments.push({ start, duration, date });
			start += duration;
			duration = null;
			nextDate = null;
		}
	}
	return segments;
}

/**
 * Timeline position (seconds) at which `date` plays. Null past the last segment, without dates,
 * or before the first segment unless `clampStart` is set.
 */
export function timeForDate(
	segments: Segment[],
	date: number,
	clampStart = false,
): number | null {
	const first = segments[0];
	if (first?.date == null) return null;
	if (date < first.date) return clampStart ? first.start : null;
	for (const seg of segments) {
		if (seg.date == null) continue;
		if (date < seg.date + seg.duration * 1000)
			return seg.start + Math.max(0, date - seg.date) / 1000;
	}
	return null;
}

/** Close enough to the end of a playlist to count as its end, with a little left to play. */
const NEAR_END_S = 2;

/** Timeline position just before the end of a playlist. Null without dates. */
export function nearEnd(segments: Segment[]): number | null {
	const first = segments[0];
	const last = segments.at(-1);
	if (!first || last?.date == null) return null;
	return Math.max(first.start, last.start + last.duration - NEAR_END_S);
}

/**
 * IVS stamps live playlists with X-SERVER-TIME when the playback session is created (by its first
 * media playlist request) and repeats it afterwards. Returns the newest stamp in ms.
 */
export function serverTimeOf(text: string): number | null {
	let newest: number | null = null;
	for (const m of text.matchAll(/X-SERVER-TIME="([\d.]+)"/g)) {
		const ms = Number.parseFloat(m[1] ?? "") * 1000;
		if (Number.isFinite(ms) && (newest === null || ms > newest)) newest = ms;
	}
	return newest;
}

/**
 * Turns IVS's low-latency hints into ordinary segments. `#EXT-X-PREFETCH` lists segments that are
 * still being produced; the CDN streams them as they're written, so a progressive loader can play
 * them seconds before they'd appear as finished segments. Their duration is assumed to match the
 * last finished segment's.
 */
export function expandPrefetch(text: string): string {
	let lastDuration: string | null = null;
	const out: string[] = [];
	for (const line of text.split("\n")) {
		if (line.startsWith("#EXTINF:")) {
			lastDuration = line.slice("#EXTINF:".length).split(",")[0] ?? null;
		}
		if (line.startsWith("#EXT-X-PREFETCH:")) {
			if (lastDuration === null) continue;
			out.push(
				`#EXTINF:${lastDuration},`,
				line.slice("#EXT-X-PREFETCH:".length).trim(),
			);
		} else {
			out.push(line);
		}
	}
	return out.join("\n");
}

/**
 * Index of the quality to use for a player `targetHeight` device pixels tall: the smallest one at
 * least about that tall, else the tallest. -1 when there are none.
 */
export function pickLevelForHeight(
	heights: number[],
	targetHeight: number,
): number {
	let best = -1;
	let tallest = -1;
	heights.forEach((h, i) => {
		if (tallest < 0 || h > (heights[tallest] ?? 0)) tallest = i;
		if (h >= targetHeight * 0.9 && (best < 0 || h < (heights[best] ?? 0)))
			best = i;
	});
	return best >= 0 ? best : tallest;
}

export interface RewriteOptions {
	/** Drop EXT-X-ENDLIST so hls.js keeps polling a recording that is still growing. */
	stripEndlist: boolean;
	/** Play segments that are still being produced (see `expandPrefetch`). */
	expandPrefetch?: boolean;
	/** Start playback at this wall-clock time (ms), via EXT-X-START. Earlier dates clamp to the first segment. */
	startDate?: number | null;
	/** Start just before the end at the latest. Otherwise hls.js picks the start when `startDate` is past it. */
	clampEnd?: boolean;
}

/** Adjusts a media playlist before hls.js parses it. Multivariant playlists pass through unchanged. */
export function rewritePlaylist(text: string, opts: RewriteOptions): string {
	if (!isMediaPlaylist(text)) return text;
	let out = opts.stripEndlist ? text.replace(/^#EXT-X-ENDLIST.*$/gm, "") : text;
	if (opts.expandPrefetch) out = expandPrefetch(out);

	if (opts.startDate != null) {
		const segments = parseSegments(out);
		const latest = opts.clampEnd ? nearEnd(segments) : null;
		let offset = timeForDate(segments, opts.startDate, true);
		if (latest !== null) offset = Math.min(offset ?? latest, latest);
		if (offset !== null) {
			out = out
				.replace(/^#EXT-X-START:.*$/gm, "")
				.replace(
					/^#EXTM3U[^\n]*/,
					(m) => `${m}\n#EXT-X-START:TIME-OFFSET=${offset.toFixed(3)}`,
				);
		}
	}
	return out;
}

export function isMediaPlaylist(text: string): boolean {
	return !text.includes("#EXT-X-STREAM-INF");
}

/** Whether a media playlist is complete, so that nothing will be added to it. */
export function isEnded(text: string): boolean {
	return /^#EXT-X-ENDLIST/m.test(text);
}

/** URL of the first media playlist that a multivariant playlist lists. */
export function firstVariant(text: string): string | null {
	return text.match(/^[^#\s].*$/m)?.[0].trim() ?? null;
}

/** Short quality name used in the UI and settings, e.g. "1080p60" or "480p". */
export function qualityLabel(height: number, frameRate: number): string {
	const fps = Math.round(frameRate);
	return fps > 30 ? `${height}p${fps}` : `${height}p`;
}

/**
 * Index of the quality to use for a saved preference: the exact label, else the best one no
 * taller than it, else the smallest. -1 when there are no qualities.
 */
export function pickQuality(labels: string[], preferred: string): number {
	const exact = labels.indexOf(preferred);
	if (exact >= 0) return exact;
	const height = (label: string) => Number.parseInt(label, 10) || 0;
	const target = height(preferred);
	let best = -1;
	let smallest = -1;
	labels.forEach((label, i) => {
		const h = height(label);
		if (h <= target && (best < 0 || h > height(labels[best] ?? ""))) best = i;
		if (smallest < 0 || h < height(labels[smallest] ?? "")) smallest = i;
	});
	return best >= 0 ? best : smallest;
}
