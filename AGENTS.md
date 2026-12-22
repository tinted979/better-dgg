# better-dgg

Tampermonkey userscript (TypeScript, Vite 8 + vite-plugin-monkey) that adds/changes functionality on destiny.gg. Built to `dist/better-dgg.user.js`.

## Commands

- `pnpm check`: typecheck → Biome lint/format check → Vitest. Run before finishing any change.
- `pnpm build`: writes `dist/better-dgg.user.js` and `dist/better-dgg.meta.js` (gitignored).
- `pnpm dev`: Vite dev server. Install the dev script (`server:Better DGG`) from the URL it prints once, and turn the released script off while using it, or both will run. Edits then reload destiny.gg by themselves. Reinstall it after changing the metadata header, for example `@match` or `@connect`.
- `pnpm format`: Biome auto-fix (formatting + import sorting). Biome uses tabs and double quotes.
- Single test: `pnpm vitest run src/lib/dom.test.ts` or `pnpm vitest run -t "name"`.

## Architecture

- `src/main.ts` works out the page context (`chat` or `site`, see `src/context.ts`), starts matching features and registers the Tampermonkey menu (top frame only).
- Features live in `src/features/<id>/` and implement `Feature` (`src/features/types.ts`). Register each one in `src/features/index.ts`. `init()` returns a cleanup that must fully undo the feature, because features are toggled live from the menu without a reload.
- Settings are stored with `GM_getValue`/`GM_setValue` through `src/lib/settings.ts`. Change listeners fire across frames and tabs, which is how a toggle in the top frame reaches the chat iframe. Feature `id`s are part of storage keys (`feature:<id>:enabled`), so don't rename released ones.
- Chat helpers are in `src/lib/chat.ts` (`onUserMessage`, `CHAT` selectors). DOM helpers (`waitForElement`, `observeElements`) are in `src/lib/dom.ts`.

## Userscript rules

- Import GM APIs and `unsafeWindow` from `"$"` (e.g. `import { GM_getValue } from "$"`). Don't use the globals. vite-plugin-monkey adds `@grant` from these imports automatically; never write `@grant` by hand.
- The metadata header (`@match`, `@run-at`, `@connect`…) is in `vite.config.ts`. Never edit the built `.user.js`.
- Import feature CSS as `./style.css?inline` and apply it with `GM_addStyle` inside `init()` (remove it in cleanup). A plain `import "./x.css"` is injected unconditionally on every page and frame.
- Prefix any classes/ids we add to the page with `bdgg-`.
- Cross-origin requests need `GM_xmlhttpRequest` plus a `connect` entry in `vite.config.ts`.
- The site's Content Security Policy only allows scripts from its own list of hosts, plus inline ones (no `eval`). That blocks vite-plugin-monkey's own dev loader, so `scripts/dev-loader.ts` replaces it: it builds the script, fetches it with `GM_xmlhttpRequest` and injects it inline. When adding to `externalGlobals`, add the library's global to `devLoader({ globals })` too.

## Releases and updates

- `main` only accepts squash-merged PRs that pass the `check` job, so releases go through a PR:
  1. On a branch: `pnpm version patch|minor|major --no-git-tag-version` (or edit `version` in `package.json` on github.com), commit as `chore: release vX.Y.Z`, open a PR and merge it.
  2. Once CI has passed on the merge commit, either run **Actions → Release → Run workflow** on `main` (or `gh workflow run release.yml --ref main`), or tag by hand: `git switch main && git pull`, then `git tag vX.Y.Z && git push origin vX.Y.Z`.
- Tag ruleset ("Release Rules"): the commit a `v*` tag points to must have passed `check`, and release tags can't be moved or deleted. Creating them isn't restricted to admins, because the Run workflow path creates them with the workflow's token (GitHub Actions can't bypass rulesets on a personal repo).
- `.github/workflows/release.yml` checks the commit is on `main` and the version matches `package.json`, runs `pnpm check`, builds and attaches `better-dgg.user.js` + `better-dgg.meta.js` to a GitHub release. A manual run also checks the version isn't released yet and CI passed, and creates the tag with the release, so nothing is published unless every check passes. Don't publish releases from the Releases page: the workflow would then fail to create the release and no files would be attached.
- `@version` comes from `package.json`. `@updateURL`/`@downloadURL` point at `releases/latest/download/` and are only set for `vite build`, so the `pnpm dev` loader never gets replaced by a release. Tampermonkey only updates when `@version` increases.
- The menu's "Check for updates" entry opens `GM_info.script.downloadURL` so Tampermonkey shows its update page.
- `.github/workflows/ci.yml` runs `pnpm check` and `pnpm build` on pushes to `main` and on PRs.

## Target site

- The single `@match https://www.destiny.gg/*` also covers `/embed/chat`. Chat is loaded both standalone and as an **iframe** in main-site pages (e.g. bigscreen), so the script runs once per frame. Use `getContext()` / `isTopFrame()` from `src/context.ts`. Don't compare `window.top === window`, because the sandboxed `window` is a proxy. Don't add `@noframes`.
- The chat page HTML has an empty `<body>`. A webpack bundle renders everything later, and chat internals are not exposed as globals, so hook into the DOM with MutationObserver.
- The chat UI is open source: https://github.com/destinygg/chat-gui. Check `assets/views/embed.html` and `assets/chat/js/messages/*.js` for current markup before writing selectors. User messages are `.msg-chat.msg-user[data-username]` inside `.chat-lines`.
- The chat WebSocket URL is in `#chat-include[data-ws-url]` (`wss://chat.destiny.gg/ws`). Hooking it would require `run-at: document-start`; the script currently uses `document-end` (DOM-only).
- The site can change without notice: fail quietly when selectors don't match.

## Tests

- Vitest + happy-dom use `vitest.config.ts`, not `vite.config.ts`, so the monkey plugin isn't loaded. There, `"$"` is aliased to the in-memory stub `src/test/gm-stub.ts`. Add stubs there when code under test uses a new GM API, and call `resetGmStub()` in `beforeEach`.
- The Kick player's engine and controls are tested against `src/test/fake-hls.ts` and `src/test/fake-video.ts`, which tests drive by hand. Extend the fakes when the engine starts using more of hls.js.
- Fakes don't show how real browsers, hls.js or destiny.gg behave. Check that manually in the browser with `pnpm dev`.
