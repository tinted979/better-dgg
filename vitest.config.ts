import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Kept separate from vite.config.ts so tests don't load vite-plugin-monkey.
// The `$` GM API module is replaced with an in-memory stub.
export default defineConfig({
	resolve: {
		alias: {
			$: fileURLToPath(new URL("./src/test/gm-stub.ts", import.meta.url)),
		},
	},
	test: {
		environment: "happy-dom",
		include: ["src/**/*.test.ts"],
	},
});
