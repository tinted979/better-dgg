import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { defineConfig } from "vite";
import monkey from "vite-plugin-monkey";
import { devLoader } from "./scripts/dev-loader.ts";

const require = createRequire(import.meta.url);

// hls.js is loaded by @require from jsDelivr, pinned to the installed version. The hash of the
// local copy is appended so the userscript manager refuses a CDN file that doesn't match it.
const HLS_FILE = "dist/hls.min.js";
const hlsHash = createHash("sha256")
	.update(readFileSync(require.resolve(`hls.js/${HLS_FILE}`)))
	.digest("hex");

// Tampermonkey polls the .meta.js and installs the .user.js when @version increases.
const RELEASES =
	"https://github.com/tinted979/better-dgg/releases/latest/download";

export default defineConfig(({ mode }) => ({
	plugins: [
		devLoader({ globals: ["Hls"] }),
		monkey({
			entry: "src/main.ts",
			userscript: {
				name: "Better DGG",
				namespace: "better-dgg",
				icon: "https://www.destiny.gg/favicon.ico",
				// Also covers /embed/chat, which runs both standalone and as an iframe.
				match: ["https://www.destiny.gg/*"],
				"run-at": "document-end",
				// kick.com: channel API. live-video.net: Kick's live playlists, whose top-level
				// playlist only allows Kick's origin for some channels.
				connect: ["kick.com", "live-video.net"],
				...(mode === "development" && {
					// A different name, so that it installs next to the released script.
					name: "server:Better DGG",
					// The dev server.
					connect: ["kick.com", "live-video.net", "127.0.0.1"],
					// All of them, so that using a new one doesn't need a reinstall.
					grant: "*",
				}),
				// Left out of the dev script so Tampermonkey doesn't replace it with a release.
				...(mode === "production" && {
					updateURL: `${RELEASES}/better-dgg.meta.js`,
					downloadURL: `${RELEASES}/better-dgg.user.js`,
				}),
			},
			// The dev script's name is already different.
			server: { prefix: false },
			build: {
				fileName: "better-dgg.user.js",
				metaFileName: true,
				externalGlobals: {
					"hls.js": [
						"Hls",
						(version, name) =>
							`https://cdn.jsdelivr.net/npm/${name}@${version}/${HLS_FILE}#sha256=${hlsHash}`,
					],
				},
			},
		}),
	],
}));
