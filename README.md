# Better DGG

[![CI](https://github.com/tinted979/better-dgg/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tinted979/better-dgg/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/tinted979/better-dgg)](https://github.com/tinted979/better-dgg/releases/latest)
[![License: MIT](https://img.shields.io/github/license/tinted979/better-dgg)](LICENSE)

A [Tampermonkey](https://www.tampermonkey.net/) userscript that improves [destiny.gg](https://www.destiny.gg). It currently replaces the Kick embed on [Bigscreen](https://www.destiny.gg/bigscreen) with a better player.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) in your browser.
2. Open **[better-dgg.user.js](https://github.com/tinted979/better-dgg/releases/latest/download/better-dgg.user.js)** and click **Install**.
3. Reload any destiny.gg tabs you already had open.

Tampermonkey installs new versions automatically. To update right away, open the Tampermonkey menu on destiny.gg and choose **🔄 Check for updates**.

## Features

### Better Kick player

Takes the place of Kick's own player when a live Kick stream is embedded on Bigscreen.

- **Quality:** pick a video quality or leave it on Auto. Your choice is remembered.
- **Live catch-up:** if you fall a little behind while watching live, the player catches up by itself.
- **Rewind:** go back through the stream while it's still live, once Kick has made its recording available. Click **LIVE** to return.
- **Playback speed:** 0.25x to 2x.
- **Latency:** see how far behind live you are in the settings menu.
- **Recovery:** playback resumes by itself after connection problems and stream restarts.

If the stream can't be loaded, you get Kick's own player instead, and the script tries again in the background.

To turn the player on or off, click **Better Kick player** in the Tampermonkey menu. It takes effect without a reload.

#### Keyboard shortcuts

| Key                              | Action             |
| -------------------------------- | ------------------ |
| <kbd>Space</kbd> or <kbd>K</kbd> | Play or pause      |
| <kbd>←</kbd> or <kbd>J</kbd>     | Back 10 seconds    |
| <kbd>→</kbd>                     | Forward 10 seconds |
| <kbd>L</kbd>                     | Jump to live       |
| <kbd>↑</kbd> / <kbd>↓</kbd>      | Volume up / down   |
| <kbd>M</kbd>                     | Mute or unmute     |
| <kbd>F</kbd>                     | Fullscreen         |

You can also double-click the video for fullscreen and scroll over the volume control to change the volume.

## Permissions

The script runs only on `https://www.destiny.gg/*`. Besides that site, it asks Tampermonkey for access to:

| Host             | Used for                                                  |
| ---------------- | --------------------------------------------------------- |
| `kick.com`       | Checking whether a channel is live and finding its stream |
| `live-video.net` | Loading Kick's live stream playlists                      |

Video playback uses [hls.js](https://github.com/video-dev/hls.js), loaded from jsDelivr at a fixed version with a SHA-256 hash to verify the file. Your settings are stored in Tampermonkey.

## Feedback

- [Report a bug or request a feature](https://github.com/tinted979/better-dgg/issues/new/choose)
- [Report a security problem privately](SECURITY.md)

## Development

You need the current [Node.js](https://nodejs.org) LTS and [pnpm](https://pnpm.io).

```sh
git clone https://github.com/tinted979/better-dgg.git
cd better-dgg
pnpm install
pnpm dev
```

`pnpm dev` prints a URL to install the development version from. Turn the released script off while you use it, or both will run.

| Command       | Description                                   |
| ------------- | --------------------------------------------- |
| `pnpm dev`    | Start the dev server; edits reload destiny.gg |
| `pnpm check`  | Run the type check, linter and tests          |
| `pnpm format` | Fix formatting and import order               |
| `pnpm build`  | Build the userscript into `dist/`             |

Run `pnpm check` before opening a pull request, and give the pull request a [Conventional Commits](https://www.conventionalcommits.org) title, such as `fix(kick-player): stop audio pops`. CI enforces both.

[AGENTS.md](AGENTS.md) covers the architecture, coding rules and release process.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for what changed in each version.

## License

[MIT](LICENSE)

Better DGG is an unofficial project and isn't affiliated with destiny.gg or Kick.
