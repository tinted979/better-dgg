import { setSetting } from "../../lib/settings";
import { AUTO, type KickEngine } from "./engine";
import { formatDuration, formatRate } from "./format";
import { type IconName, icon } from "./icons";

export const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
export const VOLUME_KEY = "kick-player:volume";
export const MUTED_KEY = "kick-player:muted";
export const QUALITY_KEY = "kick-player:quality";

const IDLE_MS = 3000;
const SEEK_STEP_S = 10;

type MenuView = "main" | "quality" | "speed";

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	return node;
}

function button(className: string, label: string): HTMLButtonElement {
	const node = el("button", `bdgg-kp__btn ${className}`);
	node.type = "button";
	setLabel(node, label);
	return node;
}

function setLabel(node: HTMLElement, label: string): void {
	node.setAttribute("aria-label", label);
	node.title = label;
}

function setIcon(node: HTMLElement, name: IconName): void {
	if (node.dataset.icon === name) return;
	node.dataset.icon = name;
	node.innerHTML = icon(name);
}

function setFill(input: HTMLInputElement): void {
	const max = Number(input.max) || 0;
	const pct = max > 0 ? (Number(input.value) / max) * 100 : 0;
	input.style.setProperty("--bdgg-kp-fill", `${pct}%`);
}

const isIn = (node: Node, ev: Event): boolean =>
	ev.target instanceof Node && node.contains(ev.target);

function sortQualities(labels: string[]): string[] {
	const key = (l: string) => {
		const [h = "0", fps = "30"] = l.split("p");
		return Number(h) * 1000 + Number(fps || 30);
	};
	return [...new Set(labels)].sort((a, b) => key(b) - key(a));
}

/** Player UI around the video element. The engine is attached once the stream is found. */
export class Controls {
	readonly root: HTMLDivElement;
	private engine: KickEngine | null = null;

	private readonly surface = el("div", "bdgg-kp__surface");
	private readonly spinner = el("div", "bdgg-kp__spinner");
	private readonly message = el("div", "bdgg-kp__message");
	private readonly messageText = el("span", "");
	private readonly unmute = button("bdgg-kp__unmute", "Unmute");
	private readonly bar = el("div", "bdgg-kp__bar");
	private readonly seekWrap = el("div", "bdgg-kp__seek");
	private readonly seek = el("input", "bdgg-kp__range bdgg-kp__seek-range");
	private readonly seekTip = el("span", "bdgg-kp__tip");
	private readonly playBtn = button("", "Play (k)");
	private readonly muteBtn = button("", "Mute (m)");
	private readonly volume = el("input", "bdgg-kp__range bdgg-kp__volume");
	private readonly liveBtn = button("bdgg-kp__live", "Jump to live (l)");
	private readonly liveText = el("span", "");
	private readonly time = el("span", "bdgg-kp__time");
	private readonly settingsWrap = el("div", "bdgg-kp__settings");
	private readonly settingsBtn = button("", "Settings");
	private readonly menu = el("div", "bdgg-kp__menu");
	private readonly pipBtn = button("", "Picture-in-picture");
	private readonly fullscreenBtn = button("", "Fullscreen (f)");

	private readonly latencyRow = el("div", "bdgg-kp__item bdgg-kp__item--info");
	private readonly latencyValue = el("span", "bdgg-kp__item-value");
	private menuView: MenuView | null = null;
	private menuKey = "";
	private dragging = false;
	private overBar = false;
	/** Whether the page was last pressed with a finger. */
	private touch = false;
	/** Whether a mouse, pen or finger pressed something in the player, and its click hasn't come yet. */
	private pressed = false;
	/** Whether the video has played with sound, so that the browser allows it. */
	private soundAllowed = false;
	private hideTimer = 0;
	private readonly cleanup: (() => void)[] = [];

	constructor(
		private readonly video: HTMLVideoElement,
		private readonly opts: { onFallback: () => void },
	) {
		this.root = el("div", "bdgg-kp embed-frame");
		this.root.tabIndex = 0;
		video.classList.add("bdgg-kp__video");
		video.playsInline = true;
		video.controls = false;

		this.seek.type = "range";
		this.seek.min = "0";
		this.seek.step = "any";
		setLabel(this.seek, "Seek");
		this.seekTip.hidden = true;
		this.seekWrap.append(this.seek, this.seekTip);

		this.volume.type = "range";
		this.volume.min = "0";
		this.volume.max = "100";
		this.volume.step = "1";
		setLabel(this.volume, "Volume");
		const volumeGroup = el("div", "bdgg-kp__volume-group");
		volumeGroup.append(this.muteBtn, this.volume);

		const liveDot = el("span", "bdgg-kp__live-dot");
		this.liveBtn.append(liveDot, this.liveText);

		this.menu.setAttribute("role", "menu");
		this.menu.hidden = true;
		setIcon(this.settingsBtn, "settings");
		this.settingsBtn.setAttribute("aria-haspopup", "menu");
		this.settingsWrap.append(this.menu, this.settingsBtn);

		setIcon(this.pipBtn, "pip");
		this.pipBtn.hidden = !document.pictureInPictureEnabled;

		const left = el("div", "bdgg-kp__group");
		left.append(this.playBtn, volumeGroup, this.liveBtn, this.time);
		const right = el("div", "bdgg-kp__group");
		right.append(this.settingsWrap, this.pipBtn, this.fullscreenBtn);
		const row = el("div", "bdgg-kp__row");
		row.append(left, right);
		this.bar.append(this.seekWrap, row);

		const latencyLabel = el("span", "");
		latencyLabel.textContent = "Latency";
		this.latencyRow.title = "How far behind Kick's server clock the picture is";
		this.latencyRow.append(latencyLabel, this.latencyValue);

		this.unmute.textContent = "Click to unmute";
		const fallback = button("bdgg-kp__fallback", "Use Kick's player");
		fallback.textContent = "Use Kick's player";
		this.listen(fallback, "click", () => this.opts.onFallback());
		this.message.append(this.messageText, fallback);

		this.root.append(
			video,
			this.surface,
			this.spinner,
			this.message,
			this.unmute,
			this.bar,
		);

		this.bind();
		this.render();
	}

	setEngine(engine: KickEngine): void {
		this.engine = engine;
		this.render();
	}

	destroy(): void {
		window.clearTimeout(this.hideTimer);
		for (const fn of this.cleanup) fn();
		if (document.fullscreenElement === this.root)
			document.exitFullscreen().catch(() => {});
		if (document.pictureInPictureElement === this.video)
			document.exitPictureInPicture().catch(() => {});
	}

	/** Refreshes everything from the video and engine state; cheap enough to call often. */
	render(): void {
		const v = this.video;
		const engine = this.engine;

		this.root.classList.toggle("bdgg-kp--paused", v.paused);
		setIcon(this.playBtn, v.paused ? "play" : "pause");
		setLabel(this.playBtn, v.paused ? "Play (k)" : "Pause (k)");

		const level = v.muted ? 0 : v.volume;
		setIcon(
			this.muteBtn,
			level === 0 ? "muted" : level < 0.5 ? "volumeLow" : "volume",
		);
		setLabel(this.muteBtn, level === 0 ? "Unmute (m)" : "Mute (m)");
		this.volume.value = String(Math.round(level * 100));
		setFill(this.volume);

		const timeline = engine?.timeline() ?? null;
		this.seek.disabled = !timeline;
		if (timeline) {
			const duration = Math.max(0, (timeline.end - timeline.start) / 1000);
			const position =
				timeline.position === null
					? duration
					: Math.min(duration, (timeline.position - timeline.start) / 1000);
			this.seek.max = String(duration);
			if (!this.dragging) this.seek.value = String(Math.max(0, position));
			setFill(this.seek);
			const shown = this.dragging ? Number(this.seek.value) : position;
			this.time.textContent = `${formatDuration(shown)} / ${formatDuration(duration)}`;
		} else {
			this.time.textContent = "";
		}

		this.liveBtn.hidden = !engine?.live;
		const atLive = engine?.atLiveEdge() ?? false;
		this.liveBtn.classList.toggle("bdgg-kp__live--at-edge", atLive);
		const behind = engine?.behindLive() ?? null;
		this.liveText.textContent =
			atLive || behind === null ? "LIVE" : `−${formatDuration(behind)}`;
		const latency = engine?.latency() ?? null;
		this.latencyValue.textContent =
			latency === null ? "–" : `${latency.toFixed(1)}s`;

		const error = engine?.error ?? null;
		this.message.hidden = error === null;
		if (error !== null) this.messageText.textContent = error;
		this.spinner.hidden =
			error !== null ||
			(engine !== null &&
				(v.paused || v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA));
		this.unmute.hidden = !(engine?.autoMuted && v.muted);

		const fullscreen = document.fullscreenElement === this.root;
		setIcon(this.fullscreenBtn, fullscreen ? "minimize" : "maximize");
		setLabel(
			this.fullscreenBtn,
			fullscreen ? "Exit fullscreen (f)" : "Fullscreen (f)",
		);

		this.renderMenu();
		this.updateIdle();
	}

	// ── events ──────────────────────────────────────────────────────────────

	private listen<K extends keyof HTMLElementEventMap>(
		target: HTMLElement,
		type: K,
		fn: (ev: HTMLElementEventMap[K]) => void,
	): void;
	private listen(
		target: EventTarget,
		type: string,
		fn: (ev: Event) => void,
		options?: AddEventListenerOptions,
	): void;
	private listen(
		target: EventTarget,
		type: string,
		fn: (ev: Event) => void,
		options?: AddEventListenerOptions,
	): void {
		target.addEventListener(type, fn, options);
		this.cleanup.push(() => target.removeEventListener(type, fn, options));
	}

	private bind(): void {
		const v = this.video;
		const render = () => this.render();
		for (const type of [
			"play",
			"pause",
			"playing",
			"waiting",
			"seeking",
			"seeked",
			"canplay",
			"ratechange",
			"loadeddata",
		]) {
			this.listen(v, type, render);
		}
		this.listen(v, "volumechange", () => {
			if (this.engine?.autoMuted && !v.muted) this.engine.autoMuted = false;
			if (!this.engine?.autoMuted) {
				setSetting(VOLUME_KEY, v.volume);
				setSetting(MUTED_KEY, v.muted);
			}
			this.render();
		});

		this.listen(this.surface, "click", () => {
			if (this.menuView) this.closeMenu();
			// A finger has no other way to bring the controls back, so it pauses with the button.
			else if (!this.touch || v.paused) this.togglePlay();
			this.wake();
		});
		this.listen(this.surface, "dblclick", () => this.toggleFullscreen());
		this.listen(this.playBtn, "click", () => this.togglePlay());
		this.listen(this.muteBtn, "click", () => this.toggleMute());
		this.listen(this.unmute, "click", () => this.toggleMute());
		this.listen(this.volume, "input", () => {
			if (this.unmutingWouldPause()) return;
			v.volume = Number(this.volume.value) / 100;
			v.muted = v.volume === 0;
		});
		this.listen(
			this.volume.parentElement as HTMLElement,
			"wheel",
			(ev: Event) => {
				const wheel = ev as WheelEvent;
				if (wheel.deltaY === 0) return;
				wheel.preventDefault();
				if (this.unmutingWouldPause()) return;
				this.changeVolume(wheel.deltaY < 0 ? 0.05 : -0.05);
			},
			{ passive: false },
		);
		this.listen(this.liveBtn, "click", () => this.engine?.goLive());
		this.listen(this.settingsBtn, "click", () =>
			this.menuView ? this.closeMenu() : this.openMenu("main"),
		);
		this.listen(this.pipBtn, "click", () => this.togglePip());
		this.listen(this.fullscreenBtn, "click", () => this.toggleFullscreen());
		this.listen(document, "fullscreenchange", render);

		this.listen(this.seek, "input", () => {
			this.dragging = true;
			this.render();
		});
		this.listen(this.seek, "change", () => this.commitSeek());
		const endDrag = () =>
			window.setTimeout(() => {
				this.dragging = false;
			}, 0);
		this.listen(this.seek, "pointerup", endDrag);
		this.listen(this.seek, "pointercancel", endDrag);
		this.listen(this.seekWrap, "pointermove", (ev) => this.showSeekTip(ev));
		this.listen(this.seekWrap, "pointerleave", () => {
			this.seekTip.hidden = true;
		});

		// Not for fingers, nor "mousemove", which browsers also send for a tap, right before its click:
		// that would then land on a control that was still hidden.
		this.listen(this.root, "pointermove", (ev) => {
			if (ev.pointerType === "touch") return;
			this.overBar = isIn(this.bar, ev);
			this.wake();
		});
		this.listen(this.root, "mouseleave", () => {
			this.root.classList.toggle("bdgg-kp--idle", !this.video.paused);
		});
		// A resting mouse also "leaves" when the bar hides, which mustn't bring it back.
		this.listen(this.bar, "pointerleave", (ev) => {
			this.overBar = false;
			if (ev.pointerType === "touch") this.wake();
		});

		// A control that was clicked keeps the focus, and with it Space and the arrow keys. Clicks
		// from the keyboard have no count.
		this.listen(this.root, "click", (ev) => {
			if (this.pressed && ev.detail > 0) this.takeFocus();
			this.pressed = false;
		});
		// Dragging a slider can end outside the player. Wait until the browser is done with the drag.
		for (const slider of [this.seek, this.volume])
			this.listen(slider, "pointerup", () => {
				if (!this.pressed) return;
				window.setTimeout(() => {
					this.takeFocus();
					// The click of a tap is still to come.
					this.pressed = this.touch;
				}, 0);
			});
		this.listen(document, "keydown", (ev) => this.onKey(ev as KeyboardEvent));
		this.listen(
			document,
			"pointerdown",
			(ev) => {
				const { pointerType, pressure } = ev as PointerEvent;
				this.touch = pointerType === "touch";
				// Screen readers click without pressure, and need the focus to stay where it is.
				this.pressed = isIn(this.root, ev) && (this.touch || pressure > 0);
				// A mouse left on the bar doesn't leave it when a finger taps elsewhere.
				if (this.touch) this.overBar = isIn(this.bar, ev);
				// The video's own click handler closes the menu; doing it here too would make that
				// same click pause.
				if (
					this.menuView &&
					ev.target !== this.surface &&
					!isIn(this.settingsWrap, ev)
				)
					this.closeMenu();
			},
			{ capture: true },
		);
	}

	private onKey(ev: KeyboardEvent): void {
		if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.defaultPrevented) return;
		const target = ev.target;
		const inside = target instanceof Node && this.root.contains(target);
		if (!inside && target !== document.body) return;
		const key = ev.key.toLowerCase();
		// Space and Enter on a focused button already click it.
		if (target instanceof HTMLButtonElement && (key === " " || key === "enter"))
			return;
		// Let the volume slider handle its own arrow keys.
		if (target === this.volume && key.startsWith("arrow")) return;

		const engine = this.engine;
		switch (key) {
			case " ":
			case "k":
				this.togglePlay();
				break;
			case "m":
				this.toggleMute();
				break;
			case "f":
				this.toggleFullscreen();
				break;
			case "l":
				engine?.goLive();
				break;
			case "arrowleft":
			case "j":
				engine?.seekBy(-SEEK_STEP_S);
				break;
			case "arrowright":
				engine?.seekBy(SEEK_STEP_S);
				break;
			case "arrowup":
				this.changeVolume(0.05);
				break;
			case "arrowdown":
				this.changeVolume(-0.05);
				break;
			case "escape":
				if (!this.menuView) return;
				this.closeMenu();
				break;
			default:
				return;
		}
		ev.preventDefault();
		this.wake();
	}

	/** Gives the keyboard back to the player, unless the menu is using it. */
	private takeFocus(): void {
		if (!this.menuView) this.root.focus({ preventScroll: true });
	}

	// ── actions ─────────────────────────────────────────────────────────────

	private togglePlay(): void {
		if (!this.engine) return;
		if (this.video.paused) this.engine.play();
		else this.video.pause();
	}

	private toggleMute(): void {
		const v = this.video;
		if (this.engine) this.engine.autoMuted = false;
		if (v.muted || v.volume === 0) {
			if (v.volume === 0) v.volume = 0.5;
			v.muted = false;
		} else {
			v.muted = true;
		}
	}

	/**
	 * Browsers can pause a muted video that gets its sound back before the viewer has clicked or
	 * pressed anything on the page. Scrolling and dragging with a finger don't count. Some viewers may
	 * have sound without that, which only shows once it has played.
	 */
	private unmutingWouldPause(): boolean {
		const v = this.video;
		if (!v.paused && !v.muted && v.volume > 0) this.soundAllowed = true;
		return (
			v.muted &&
			!this.soundAllowed &&
			navigator.userActivation?.hasBeenActive === false
		);
	}

	private changeVolume(delta: number): void {
		const v = this.video;
		v.volume = Math.min(1, Math.max(0, (v.muted ? 0 : v.volume) + delta));
		v.muted = v.volume === 0;
		if (this.engine) this.engine.autoMuted = false;
	}

	private toggleFullscreen(): void {
		if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
		else this.root.requestFullscreen().catch(() => {});
	}

	private togglePip(): void {
		if (document.pictureInPictureElement === this.video)
			document.exitPictureInPicture().catch(() => {});
		else this.video.requestPictureInPicture().catch(() => {});
	}

	private commitSeek(): void {
		const timeline = this.engine?.timeline();
		if (timeline)
			this.engine?.seekToDate(timeline.start + Number(this.seek.value) * 1000);
		this.dragging = false;
		this.render();
	}

	private showSeekTip(ev: PointerEvent): void {
		const timeline = this.engine?.timeline();
		const rect = this.seek.getBoundingClientRect();
		if (!timeline || rect.width <= 0) {
			this.seekTip.hidden = true;
			return;
		}
		const x = Math.min(rect.width, Math.max(0, ev.clientX - rect.left));
		const seconds = (x / rect.width) * ((timeline.end - timeline.start) / 1000);
		this.seekTip.textContent = formatDuration(seconds);
		this.seekTip.style.left = `${x}px`;
		this.seekTip.hidden = false;
	}

	// ── auto-hide ───────────────────────────────────────────────────────────

	/** Shows the controls because the viewer did something, until they stop. */
	private wake(): void {
		this.root.classList.add("bdgg-kp--used");
		this.root.classList.remove("bdgg-kp--idle");
		this.startHideTimer();
	}

	private startHideTimer(): void {
		window.clearTimeout(this.hideTimer);
		this.hideTimer = window.setTimeout(() => {
			this.hideTimer = 0;
			this.updateIdle(true);
		}, IDLE_MS);
	}

	private updateIdle(timedOut = false): void {
		const keepVisible =
			this.video.paused ||
			this.menuView !== null ||
			this.overBar ||
			!this.message.hidden;
		if (keepVisible) this.root.classList.remove("bdgg-kp--idle");
		else if (timedOut) this.root.classList.add("bdgg-kp--idle");
		// Also hide controls the viewer never touched, or that something else kept up until now.
		else if (!this.hideTimer && !this.root.classList.contains("bdgg-kp--idle"))
			this.startHideTimer();
	}

	// ── settings menu ───────────────────────────────────────────────────────

	private openMenu(view: MenuView): void {
		this.menuView = view;
		this.settingsBtn.setAttribute("aria-expanded", "true");
		this.renderMenu(true);
		this.menu.querySelector<HTMLElement>("[role^=menuitem]")?.focus();
	}

	private closeMenu(): void {
		this.menuView = null;
		this.settingsBtn.setAttribute("aria-expanded", "false");
		this.renderMenu(true);
	}

	private renderMenu(force = false): void {
		const engine = this.engine;
		this.menu.hidden = !this.menuView || !engine;
		if (!this.menuView || !engine) return;

		const quality = engine.quality();
		const qualities = sortQualities(engine.qualities());
		const rate = engine.rate;
		const key = JSON.stringify([this.menuView, quality, qualities, rate]);
		if (!force && key === this.menuKey) return;
		this.menuKey = key;

		const items: HTMLElement[] = [];
		if (this.menuView === "main") {
			const qualityText =
				quality.selected === AUTO
					? `Auto${quality.playing ? ` (${quality.playing})` : ""}`
					: (quality.playing ?? quality.selected);
			items.push(
				this.navItem("Quality", qualityText, "quality"),
				this.navItem("Speed", formatRate(rate), "speed"),
				this.latencyRow,
			);
		} else if (this.menuView === "quality") {
			items.push(this.headerItem("Quality"));
			for (const label of [AUTO, ...qualities]) {
				items.push(
					this.radioItem(
						label === AUTO ? "Auto" : label,
						label === quality.selected,
						() => {
							engine.setQuality(label);
							setSetting(QUALITY_KEY, label);
						},
					),
				);
			}
		} else {
			items.push(this.headerItem("Speed"));
			for (const r of RATES) {
				items.push(
					this.radioItem(formatRate(r), r === rate, () => engine.setRate(r)),
				);
			}
		}
		this.menu.replaceChildren(...items);
	}

	private navItem(label: string, value: string, view: MenuView): HTMLElement {
		const item = button("bdgg-kp__item", label);
		item.setAttribute("role", "menuitem");
		item.innerHTML = `<span></span><span class="bdgg-kp__item-value"><span></span>${icon("chevronRight", 16)}</span>`;
		const [name, valueEl] = item.querySelectorAll("span");
		if (name) name.textContent = label;
		const valueText = valueEl?.querySelector("span");
		if (valueText) valueText.textContent = value;
		item.addEventListener("click", () => this.openMenu(view));
		return item;
	}

	private headerItem(label: string): HTMLElement {
		const item = button("bdgg-kp__item bdgg-kp__item--header", "Back");
		item.setAttribute("role", "menuitem");
		item.innerHTML = `${icon("chevronLeft", 16)}<span></span>`;
		const text = item.querySelector("span");
		if (text) text.textContent = label;
		item.addEventListener("click", () => this.openMenu("main"));
		return item;
	}

	private radioItem(
		label: string,
		checked: boolean,
		select: () => void,
	): HTMLElement {
		const item = button("bdgg-kp__item", label);
		item.setAttribute("role", "menuitemradio");
		item.setAttribute("aria-checked", String(checked));
		item.innerHTML = `<span class="bdgg-kp__check">${checked ? icon("check", 16) : ""}</span><span></span>`;
		const text = item.querySelectorAll("span")[1];
		if (text) text.textContent = label;
		item.addEventListener("click", () => {
			select();
			this.closeMenu();
		});
		return item;
	}
}
