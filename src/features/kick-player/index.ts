import Hls from "hls.js";
import { GM_addStyle } from "$";
import { isTopFrame } from "../../context";
import { log } from "../../lib/log";
import { HttpError } from "../../lib/request";
import type { Feature } from "../types";
import { watchKickEmbeds } from "./embed";
import { fetchLiveChannel, type LiveChannel } from "./kick-api";
import { KickPlayer } from "./player";
import css from "./style.css?inline";

export const kickPlayer: Feature = {
	id: "kick-player",
	name: "Better Kick player",
	contexts: ["site"],
	defaultEnabled: true,

	init() {
		if (!isTopFrame() || !location.pathname.startsWith("/bigscreen"))
			return undefined;
		const embed = document.getElementById("embed");
		if (!embed) return undefined;
		if (!Hls.isSupported()) {
			log.warn("kick player: this browser can't play HLS");
			return undefined;
		}
		const style = GM_addStyle(css);

		const stop = watchKickEmbeds<LiveChannel>(
			embed,
			(iframe, slug, fail, channel) => {
				const player = new KickPlayer(slug, () => fail());
				iframe.replaceWith(player.root);
				player.start(channel).catch((err) => {
					log.warn(`kick player: using Kick's embed for ${slug}`, err);
					const unknown = err instanceof HttpError && err.status === 404;
					fail(!unknown);
				});
				return {
					root: player.root,
					dispose(restore) {
						player.destroy();
						if (restore && player.root.isConnected)
							player.root.replaceWith(iframe);
						else player.root.remove();
					},
				};
			},
			fetchLiveChannel,
		);

		return () => {
			stop();
			style.remove();
		};
	},
};
