import { GM_addStyle } from "$";
import { isTopFrame } from "../../context";
import { log } from "../../lib/log";
import type { Feature } from "../types";
import { watchKickEmbeds } from "./embed";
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
		const style = GM_addStyle(css);

		const stop = watchKickEmbeds(embed, (iframe, slug, fail) => {
			const player = new KickPlayer(slug, fail);
			iframe.replaceWith(player.root);
			player.start().catch((err) => {
				log.warn(`kick player: using Kick's embed for ${slug}`, err);
				fail();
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
		});

		return () => {
			stop();
			style.remove();
		};
	},
};
