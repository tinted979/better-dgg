# Changelog

What changed for people using the script, newest first. Versions follow [Semantic Versioning](https://semver.org), and the format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.3] - 2026-12-22

### Changed

- Kick player: while watching live, automatic quality goes up when you make the player bigger, and recovers after a rough patch instead of staying low.
- Kick player: the controls hide after 3 seconds even if you never touched the player.

### Fixed

- Kick player: playback recovers by itself after connection problems instead of stopping or loading forever.
- Kick player: if the stream's recording stops being available while you're rewound, you're taken back to live.
- Kick player: going fullscreen with a double click no longer stops the player from keeping up with live.
- Kick player: if you skip back to just behind live, or fall behind in slow motion, you stay there.
- Kick player: clicking the video to close the settings menu no longer pauses it.
- Kick player: when a new stream starts, it plays at normal speed, and the unmute prompt stays if it's still muted.
- Kick player: the delay behind live is measured correctly after your computer has been asleep.

## [0.1.2] - 2026-12-20

### Fixed

- Kick player: audio no longer pops every few seconds while watching live.

## [0.1.1] - 2026-12-20

No changes to the script itself.

## [0.1.0] - 2026-12-20

### Added

- Better Kick player on Bigscreen, with quality selection, live catch-up and playback speed control.
