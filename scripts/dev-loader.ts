import { relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { build, type Plugin, type ViteDevServer } from "vite";

// destiny.gg's Content Security Policy blocks scripts from the dev server, so vite-plugin-monkey's
// own dev loader does nothing there. This one downloads the built script with GM_xmlhttpRequest
// and injects it inline, which the policy allows, without changing any browser settings.

const INSTALL_PATH = "/__vite-plugin-monkey.install.user.js";
const BUNDLE_PATH = "/__bdgg/bundle";
const UPDATE_PATH = "/__bdgg/update";
/** How long an update request is held open before the page has to ask again. */
const POLL_MS = 25_000;

interface Bundle {
	/** Changes when pages should reload. */
	version: number;
	code?: string;
	error?: string;
}

interface DevLoaderOptions {
	/** Variables that `@require`d libraries define, which the built script expects to find. */
	globals: string[];
}

/** Serves an installable dev script in place of vite-plugin-monkey's. Must come before it. */
export function devLoader({ globals }: DevLoaderOptions): Plugin {
	return {
		name: "bdgg:dev-loader",
		apply: "serve",
		configureServer(server) {
			const { logger, root } = server.config;
			// Starts from the clock so that pages also reload after the server restarts.
			let version = Date.now();
			let lastCode: string | undefined;
			let bundle: Promise<Bundle> | undefined;
			const waiting = new Set<() => void>();

			const rebuild = async (): Promise<Bundle> => {
				try {
					const code = await buildScript(server);
					if (lastCode !== undefined && code !== lastCode) version++;
					lastCode = code;
					return { version, code };
				} catch (err) {
					const error = err instanceof Error ? err.message : String(err);
					logger.error(`[dev-loader] build failed: ${error}`);
					return { version, error: stripVTControlCharacters(error) };
				}
			};

			server.watcher.on("all", (_event, file) => {
				// Nothing to update until a page has asked for the script.
				if (!bundle || !/^src[\\/]/.test(relative(root, file))) return;
				bundle = bundle.then(rebuild);
				bundle.then(() => {
					for (const check of waiting) check();
				});
			});

			server.middlewares.use(INSTALL_PATH, async (_req, res, next) => {
				try {
					const url = server.resolvedUrls?.local[0];
					if (!url) throw new Error("the dev server has no local URL");
					const script = await buildScript(server);
					res.setHeader("content-type", "application/javascript");
					res.end(createLoader(script, new URL(url).origin, globals));
				} catch (err) {
					next(err);
				}
			});

			server.middlewares.use(BUNDLE_PATH, async (_req, res) => {
				bundle ??= rebuild();
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify(await bundle));
			});

			server.middlewares.use(UPDATE_PATH, (req, res) => {
				const since = new URLSearchParams(req.url?.split("?")[1]).get("since");
				const finish = () => {
					clearTimeout(timer);
					waiting.delete(check);
					res.setHeader("content-type", "application/json");
					res.end(JSON.stringify({ version }));
				};
				const check = () => {
					if (String(version) !== since) finish();
				};
				const timer = setTimeout(finish, POLL_MS);
				waiting.add(check);
				res.on("close", () => {
					clearTimeout(timer);
					waiting.delete(check);
				});
				check();
			});
		},
	};
}

/** Builds the userscript, metadata header included, without writing it to disk. */
async function buildScript(server: ViteDevServer): Promise<string> {
	const { configFile, mode, root } = server.config;
	const result = await build({
		root,
		mode,
		configFile,
		logLevel: "silent",
		build: { write: false, minify: false },
	});
	for (const { output } of [result].flat() as { output: unknown[] }[]) {
		for (const file of output as { fileName: string; code?: string }[]) {
			if (file.fileName.endsWith(".user.js") && file.code) return file.code;
		}
	}
	throw new Error("the build produced no .user.js file");
}

function createLoader(
	script: string,
	origin: string,
	globals: string[],
): string {
	const end = "// ==/UserScript==";
	const header = script.slice(0, script.indexOf(end) + end.length);
	const grants = [...header.matchAll(/^\/\/ @grant\s+(\w+)$/gm)].map(
		([, name]) => name as string,
	);
	const names = [...new Set([...grants, "GM", ...globals])];
	const values = names.map(
		(name) => `typeof ${name} === "undefined" ? undefined : ${name}`,
	);
	return `${header}

(async () => {
	const get = (path) =>
		new Promise((resolve, reject) => {
			GM_xmlhttpRequest({
				method: "GET",
				url: ${JSON.stringify(origin)} + path,
				onload: (res) =>
					res.status === 200
						? resolve(JSON.parse(res.responseText))
						: reject(new Error("HTTP " + res.status)),
				onerror: () => reject(new Error("can't reach the dev server. Is it running?")),
			});
		});

	// The page's policy allows inline scripts but not eval. The script leaves a function behind
	// that takes the GM APIs as arguments, because it can't see this sandbox's variables.
	const run = (code) => {
		const key = "__bdgg-dev";
		const script = document.createElement("script");
		script.textContent =
			"document[" + JSON.stringify(key) + "] = (" + ${JSON.stringify(names.join(", "))} + ") => {" +
			code +
			"\\n};\\n//# sourceURL=better-dgg.dev.js";
		(document.head || document.documentElement).append(script);
		script.remove();
		const start = document[key];
		delete document[key];
		if (!start) throw new Error("the page blocked the injected script");
		start(
			${values.join(",\n\t\t\t")},
		);
	};

	let version;
	try {
		const bundle = await get(${JSON.stringify(BUNDLE_PATH)});
		version = bundle.version;
		if (bundle.error) throw new Error("build failed: " + bundle.error);
		run(bundle.code);
	} catch (err) {
		console.error("[better-dgg dev]", err);
	}

	// Reload when the script changes. The top frame's reload covers the chat iframe too.
	if (version === undefined || unsafeWindow.top !== unsafeWindow.self) return;
	for (;;) {
		try {
			const latest = await get(${JSON.stringify(UPDATE_PATH)} + "?since=" + version);
			if (latest.version !== version) return location.reload();
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 5000));
		}
	}
})();
`;
}
