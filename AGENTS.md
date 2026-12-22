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

## Shipping changes

- `main` only accepts squash-merged PRs that pass the `check` job. Branch from an up-to-date `origin/main`, with one topic per PR.
- PR titles follow [Conventional Commits](https://www.conventionalcommits.org), for example `fix(kick-player): stop audio pops`; `check` enforces it. The title and body become the commit on `main`, and the type decides the next version, so use `feat` and `fix` only for changes users get.
- In the PR body, say what changed and why, and what was and wasn't tested.
- Agents: open a PR when asked to, but only merge it when the user says so.

## Releases and updates

- To release, use the `release` skill (`.claude/skills/release/SKILL.md`), which has the full steps. In short: a PR named `chore: release vX.Y.Z` bumps `version` in `package.json` and adds that version's notes to `CHANGELOG.md`. Merging it publishes it.
- The `release` job in `.github/workflows/ci.yml` runs on `main` after `check` passes, when the version in `package.json` has no tag yet. It builds the script and creates the tag and the GitHub release together, with `better-dgg.user.js` and `better-dgg.meta.js` attached. If it fails, re-run it from the Actions page.
- `check` fails when an unreleased version has no notes in `CHANGELOG.md`. `node scripts/release-notes.ts` prints them.
- Don't create tags or releases by hand: the job skips a version that already has a tag, so no files would be attached. The tag ruleset ("Release Rules") requires a tagged commit to have passed `check`, and stops release tags from being moved or deleted.
- `@version` comes from `package.json`. `@updateURL`/`@downloadURL` point at `releases/latest/download/` and are only set for release builds, so the `pnpm dev` script never gets replaced by a release. Tampermonkey only updates when `@version` increases.
- The menu's "Check for updates" entry opens `GM_info.script.downloadURL` so Tampermonkey shows its update page.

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
