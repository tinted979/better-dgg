import { parseSegments, serverTimeOf } from "./playlist";

/**
 * Kick's server time, estimated from live playlists. The local clock can be seconds off, which
 * would make latency meaningless, so latency is always measured against this instead.
 */
export class ServerClock {
	private offset: number | null = null;
	private lastStamp = 0;
	/** The offset is at least this, because a stamp is made before the answer with it arrives. */
	private minOffset = -Infinity;
	/** The local time at which this page's own clock, which nobody can change, was at 0. */
	private localOrigin = 0;

	get synced(): boolean {
		return this.offset !== null;
	}

	/**
	 * Feed every playlist with the local times (epoch ms) its request was sent and its first byte
	 * arrived. A new X-SERVER-TIME was stamped by this very request, so it happened in between.
	 */
	observe(text: string, sent: number, firstByte: number): void {
		const stamp = serverTimeOf(text);
		if (stamp === null) return;
		// If the answer to the request that made the stamp got lost, the stamp is old by the time a later
		// one brings it. The clock can't be behind what earlier stamps showed, though, nor behind the end
		// of a segment, which isn't listed before that.
		if (stamp > this.lastStamp) {
			this.lastStamp = stamp;
			// The local time may have been changed since the last one.
			const localOrigin = Date.now() - performance.now();
			this.minOffset -= localOrigin - this.localOrigin;
			this.localOrigin = localOrigin;
			this.minOffset = Math.max(this.minOffset, stamp - firstByte);
			this.offset = Math.max(this.minOffset, stamp - (sent + firstByte) / 2);
		}
		const last = parseSegments(text).at(-1);
		if (this.offset === null || last?.date == null) return;
		const ended = last.date + last.duration * 1000;
		this.offset = Math.max(this.offset, ended - firstByte);
	}

	/** Estimated server time in ms (the local time until synced). */
	now(): number {
		return Date.now() + (this.offset ?? 0);
	}
}
