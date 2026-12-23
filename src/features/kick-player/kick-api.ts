import { gmGetJson } from "../../lib/request";

// Undocumented endpoints used by kick.com's own site; every field is treated as optional.

export interface KickChannel {
	/** Signed IVS live playlist; expires after a few minutes, so fetch a fresh one when it fails. */
	playbackUrl: string | null;
	isLive: boolean;
	livestreamId: number | null;
	startTime: number | null;
}

export type LiveChannel = KickChannel & { playbackUrl: string };

interface ChannelResponse {
	playback_url?: string | null;
	livestream?: {
		id?: number;
		is_live?: boolean;
		start_time?: string;
	} | null;
}

interface VideoEntry {
	id?: number;
	is_live?: boolean;
	video?: { uuid?: string } | null;
}

interface VodResponse {
	data?: { source?: string | null } | null;
}

/** Kick's "YYYY-MM-DD HH:MM:SS" timestamps are UTC. */
export function parseKickTime(value: string | undefined): number | null {
	if (!value) return null;
	const ms = Date.parse(`${value.replace(" ", "T")}Z`);
	return Number.isFinite(ms) ? ms : null;
}

export function parseChannel(json: ChannelResponse): KickChannel {
	const live = json.livestream ?? null;
	return {
		playbackUrl: json.playback_url || null,
		isLive: live?.is_live === true,
		livestreamId: live?.id ?? null,
		startTime: parseKickTime(live?.start_time),
	};
}

/**
 * The recording id of the current stream. Without the livestream's id, that's the live entry. With it,
 * a live entry that doesn't match is the stream before, because the list is a bit behind.
 */
export function findLiveVodId(
	videos: VideoEntry[],
	livestreamId: number | null,
): string | null {
	if (!Array.isArray(videos)) return null;
	const entry = videos.find((v) =>
		livestreamId === null ? v.is_live : v.id === livestreamId,
	);
	return entry?.video?.uuid ?? null;
}

const kickUrl = (slug: string, path = "") =>
	`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}${path}`;

export async function fetchChannel(
	slug: string,
	timeout?: number,
): Promise<KickChannel> {
	return parseChannel(await gmGetJson<ChannelResponse>(kickUrl(slug), timeout));
}

/** The channel if it has a stream to play, else null. */
export async function fetchLiveChannel(
	slug: string,
	timeout?: number,
): Promise<LiveChannel | null> {
	const channel = await fetchChannel(slug, timeout);
	const { isLive, playbackUrl } = channel;
	return isLive && playbackUrl ? { ...channel, playbackUrl } : null;
}

/**
 * HLS playlist of the current stream's recording, which covers the stream from its start and
 * grows while it's live. Resolved through DGG's own same-origin endpoint, which its Kick VOD
 * player uses. Null when the recording isn't listed (yet).
 */
export async function fetchRecordingUrl(
	slug: string,
	livestreamId: number | null,
): Promise<string | null> {
	// Kick lets browsers keep this list for 4 hours. A new address every minute gets around that, and
	// viewers who ask in the same minute can still share an answer from Kick's CDN.
	const minute = Math.floor(Date.now() / 60_000);
	const videos = await gmGetJson<VideoEntry[]>(
		kickUrl(slug, `/videos?t=${minute}`),
	);
	const vodId = findLiveVodId(videos, livestreamId);
	if (!vodId) return null;

	const res = await fetch(
		`/api/kick/vod/${encodeURIComponent(slug)}/${encodeURIComponent(vodId)}`,
		{ headers: { Accept: "application/json" } },
	);
	if (!res.ok) return null;
	const json = (await res.json()) as VodResponse;
	return json.data?.source || null;
}
