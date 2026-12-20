import { serverTimeOf } from "./playlist";

/**
 * Kick's server time, estimated from live playlists. The local clock can be seconds off, which
 * would make latency meaningless, so latency is always measured against this instead.
 */
export class ServerClock {
	private offset: number | null = null;
	private lastStamp = 0;

	get synced(): boolean {
		return this.offset !== null;
	}

	/**
	 * Feed every playlist with the local times (epoch ms) its request was sent and its first byte
	 * arrived. A new X-SERVER-TIME was stamped by this very request, so it happened in between.
	 */
	observe(text: string, sent: number, firstByte: number): void {
		const stamp = serverTimeOf(text);
		if (stamp === null || stamp <= this.lastStamp) return;
		this.lastStamp = stamp;
		this.offset = stamp - (sent + firstByte) / 2;
	}

	/** Estimated server time in ms (the local time until synced). */
	now(): number {
		return Date.now() + (this.offset ?? 0);
	}
}
