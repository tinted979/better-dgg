# Changelog

What changed for people using the script, newest first. Versions follow [Semantic Versioning](https://semver.org), and the format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.9] - 2026-12-30

### Changed

- Kick player: after connection trouble, the video skips ahead to near live when you've missed a lot, instead of slowly catching up.

### Fixed

- Kick player: short pauses and interruptions no longer add up until you're far behind live. If you pause or rewind by about 4 seconds or more, you still keep your place until you click LIVE.
- Kick player: when the browser pauses a muted stream in a background tab, it goes on at live when you come back to the tab.
- Kick player: it no longer shows LIVE while you're several seconds behind after a long connection problem.
- Kick player: a brief loading problem no longer leaves you stuck at the lowest quality.
- Kick player: clicking LIVE when you're already close to live no longer jumps back.

## [0.1.8] - 2026-12-24

### Changed

- Kick player: if you're paused or a bit behind live when the streamer restarts, you usually keep your place in the new stream instead of being moved to live. If you're watching faster than normal, that speed usually stays on until you've caught up.

### Fixed

- Kick player: after the streamer restarts and the new stream is already playing, it's no longer interrupted again up to a minute later.

## [0.1.7] - 2026-12-23

### Fixed

- Kick player: if you open the page before the stream starts, or Kick can't be reached for a moment, you're no longer stuck with Kick's own player until you reload. This player takes over by itself, usually within a minute, unless you chose Kick's player or have it in fullscreen.
- Kick player: rewinding far back no longer stays unavailable for hours when you open the page just as a stream starts.
- Kick player: after the streamer restarts, rewinding no longer shows the previous stream.

## [0.1.6] - 2026-12-23

### Changed

- Kick player: on touch screens, tapping the video shows the controls instead of pausing. Use the pause button to pause.

### Fixed

- Kick player: if you had paused, it stays paused when the channel starts a new stream, instead of playing with sound.
- Kick player: after you click a button or drag a slider, Space pauses and the arrow keys work for the player again.
- Kick player: scrolling over the volume no longer pauses a muted stream when you haven't clicked anything on the page yet.
- Kick player: on touch screens, tapping no longer presses buttons that are hidden, and the controls hide again after you've used them.

## [0.1.5] - 2026-12-23

### Fixed

- Kick player: after "Playback failed", the player starts again by itself as long as the stream is live. Pressing Play restarts it too.
- Kick player: when the live video cuts out but the stream goes on, for example after the streamer reconnects, you're taken back to live instead of being stuck on the last picture.
- Kick player: a video error no longer changes the quality you chose.

## [0.1.4] - 2026-12-23

### Fixed

- Kick player: pausing for a while or going back a little no longer throws you back to live.
- Kick player: pressing the skip keys several times, or clicking the seek bar again while it's loading, takes you where you asked.
- Kick player: changing the quality while you're a bit behind live keeps your place.
- Kick player: when you're watching faster than normal, a short hiccup no longer resets the speed and jumps to live.
- Kick player: when a stream ends while you're watching live, you see its last few seconds instead of starting again from the beginning.
- Kick player: when you're rewound, losing your connection for a while no longer freezes playback or skips far ahead.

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
