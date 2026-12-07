/**
 * 音乐播放器组件（MusicPlayer.astro）的视图逻辑。
 *
 * 播放状态由 MusicManager.astro 创建的 window.__fireflyMusic 统一管理，
 * 状态变化通过 window 上的 fm:* 事件广播；这里只负责把状态画到每个播放器组件上，
 * 并把按钮操作转交给管理器。
 *
 * 页面上同时有导航栏、侧边栏、移动端底栏三个播放器，都在 Swup 不替换的区域。
 * 原先每个组件各内联一份约 27 KB 的脚本，而换页时 @swup/scripts-plugin 会重跑
 * 页面上的所有脚本，给同一个组件重复绑定监听（点一次播放触发两遍，互相抵消）。
 * 现在整页只加载这一个打包模块，每个组件只初始化一次。
 */

type MusicManager = NonNullable<Window["__fireflyMusic"]>;
type MusicState = ReturnType<MusicManager["getState"]>;
type Track = MusicState["playlist"][number];
type LyricLine = MusicState["lyrics"][number];

export interface MusicViewConfig {
	showLyrics: boolean;
	i18n: {
		noPlaying: string;
		lyrics: string;
		noLyrics: string;
		loadingLyrics: string;
		failedLyrics: string;
		noSongs: string;
		error: string;
		play: string;
		pause: string;
		noCover: string;
		music: string;
	};
}

/** 组件根元素的选择器；配置以 JSON 放在 data-music-view 属性上 */
const WIDGET_SELECTOR = ".music-player-widget[data-music-view]";
/** 已初始化标记（data-music-init），防止重复绑定 */
const INIT_FLAG = "musicInit";

/** 播放列表虚拟滚动：每项高度与上下额外渲染的条数 */
const ITEM_H = 42;
const OVERSCAN = 8;

const PLAY_BUTTON_IDLE = [
	"bg-(--btn-regular-bg)",
	"hover:bg-(--btn-regular-bg-hover)",
	"active:bg-(--btn-regular-bg-active)",
	"text-(--primary)",
];
const PLAY_BUTTON_ACTIVE = [
	"bg-(--primary)",
	"text-white",
	"hover:brightness-110",
];

function mustQuery<T extends Element = HTMLElement>(
	root: ParentNode,
	selector: string,
): T {
	const el = root.querySelector<T>(selector);
	if (!el) throw new Error(`music player: missing ${selector}`);
	return el;
}

function queryWidgetElements(widget: HTMLElement) {
	const q = <T extends Element = HTMLElement>(selector: string) =>
		mustQuery<T>(widget, selector);
	const template = document.getElementById(
		`playlist-item-template-${widget.id}`,
	);
	if (!(template instanceof HTMLTemplateElement)) {
		throw new Error("music player: missing playlist item template");
	}
	return {
		loading: q(".music-loading"),
		cover: q<HTMLImageElement>(".music-cover"),
		title: q(".music-title"),
		artist: q(".music-artist"),
		progressBar: q(".progress-bar"),
		progressThumb: q(".progress-thumb"),
		progressContainer: q(".progress-container"),
		currentTime: q(".current-time"),
		totalTime: q(".total-time"),
		btnPlay: q(".btn-play"),
		iconPlay: q<SVGElement>(".icon-play"),
		iconPause: q<SVGElement>(".icon-pause"),
		btnPrev: q(".btn-prev"),
		btnNext: q(".btn-next"),
		btnRepeat: q(".btn-repeat"),
		iconRepeat: q<SVGElement>(".icon-repeat"),
		iconRepeatOne: q<SVGElement>(".icon-repeat-one"),
		iconShuffle: q<SVGElement>(".icon-shuffle"),
		btnMute: q(".btn-mute"),
		iconVolHigh: q<SVGElement>(".icon-vol-high"),
		iconVolMute: q<SVGElement>(".icon-vol-mute"),
		volContainer: q(".vol-container"),
		volBar: q(".vol-bar"),
		btnLrc: q(".btn-lrc-toggle"),
		iconLrcOn: q<SVGElement>(".icon-lrc-on"),
		iconLrcOff: q<SVGElement>(".icon-lrc-off"),
		lrcDrawer: q(".lrc-drawer"),
		lrcContainer: q(".lrc-container"),
		btnDrawer: q(".btn-drawer-toggle"),
		playlistDrawer: q(".playlist-drawer"),
		playlistContainer: q(".playlist-container"),
		itemTemplate: template,
	};
}

/** 歌词抽屉里的提示文字 */
function hintLine(text: string, withRole = false): HTMLDivElement {
	const el = document.createElement("div");
	el.className = "text-neutral-400 text-sm py-10";
	if (withRole) el.setAttribute("role", "option");
	el.textContent = text;
	return el;
}

function setDrawerOpen(drawer: HTMLElement, open: boolean): void {
	drawer.style.gridTemplateRows = open ? "1fr" : "0fr";
	drawer.classList.toggle("opacity-100", open);
	drawer.classList.toggle("opacity-0", !open);
}

function setToggleActive(button: HTMLElement, active: boolean): void {
	button.classList.toggle("text-(--primary)", active);
	button.classList.toggle("text-neutral-400", !active);
}

function initWidget(
	widget: HTMLElement,
	mgr: MusicManager,
	cfg: MusicViewConfig,
): void {
	const ui = queryWidgetElements(widget);

	// ── 本组件的局部状态（抽屉、用户滚动、虚拟滚动） ──────────
	const local = {
		isUserScrolling: false,
		scrollTimeout: 0 as ReturnType<typeof setTimeout> | 0,
		currentLrcIndex: -1,
	};
	const vs = {
		playlist: [] as Track[],
		currentIndex: -1,
		renderedStart: -1,
		renderedEnd: -1,
		renderedEls: {} as Record<number, HTMLElement>,
		scrollRaf: 0,
		drawerOpen: false,
	};

	// ── 界面更新 ────────────────────────────────────────────
	function setLoading(loading: boolean): void {
		ui.loading.classList.toggle("opacity-0", !loading);
		ui.loading.classList.toggle("pointer-events-none", !loading);
	}

	function setItemPlaying(item: Element, isPlaying: boolean): void {
		const eqBars = item.querySelector(".eq-bars");
		const playIcon = item.querySelector(".eq-play-icon");
		eqBars?.classList.toggle("hidden", !isPlaying);
		eqBars?.classList.toggle("flex", isPlaying);
		playIcon?.classList.toggle("hidden", isPlaying);
	}

	function updatePlayStateUI(isPlaying: boolean): void {
		for (const cls of PLAY_BUTTON_ACTIVE) {
			ui.btnPlay.classList.toggle(cls, isPlaying);
		}
		for (const cls of PLAY_BUTTON_IDLE) {
			ui.btnPlay.classList.toggle(cls, !isPlaying);
		}
		ui.iconPlay.classList.toggle("hidden", isPlaying);
		ui.iconPause.classList.toggle("hidden", !isPlaying);
		ui.cover.style.animationPlayState = isPlaying ? "running" : "paused";
		const label = isPlaying ? cfg.i18n.pause : cfg.i18n.play;
		ui.btnPlay.setAttribute("aria-label", label);
		ui.btnPlay.title = label;
		for (const item of ui.playlistContainer.querySelectorAll(
			'.playlist-item[aria-current="true"]',
		)) {
			setItemPlaying(item, isPlaying);
		}
	}

	function updateModeUI(playMode: number): void {
		const base = "p-2 active:scale-95 transition-colors ";
		ui.btnRepeat.className =
			playMode === 0
				? `${base}text-neutral-300 dark:text-neutral-600 hover:text-[var(--primary)]`
				: `${base}text-(--primary)`;
		ui.iconRepeat.classList.toggle("hidden", playMode !== 0);
		ui.iconRepeatOne.classList.toggle("hidden", playMode !== 1);
		ui.iconShuffle.classList.toggle("hidden", playMode === 0 || playMode === 1);
	}

	function updateVolumeUI(volume: number, isMuted: boolean): void {
		const pct = isMuted ? 0 : volume * 100;
		ui.volBar.style.width = `${pct}%`;
		ui.volContainer.setAttribute("aria-valuenow", Math.round(pct).toString());
		const muted = isMuted || volume === 0;
		ui.iconVolHigh.classList.toggle("hidden", muted);
		ui.iconVolMute.classList.toggle("hidden", !muted);
	}

	function updateProgressUI(
		progress: number,
		currentTimeStr: string,
		durationStr: string,
	): void {
		ui.progressBar.style.width = `${progress}%`;
		ui.progressThumb.style.left = `${progress}%`;
		ui.progressContainer.setAttribute(
			"aria-valuenow",
			Math.round(progress).toString(),
		);
		ui.currentTime.innerText = currentTimeStr;
		ui.totalTime.innerText = durationStr;
	}

	function updateTrackUI(track: Track | null): void {
		if (!track) return;
		ui.title.innerText = track.name;
		ui.title.title = track.name;
		ui.artist.innerText = track.artist;
		ui.artist.title = track.artist;

		ui.cover.classList.add("opacity-0");
		if (track.pic) {
			ui.cover.src = track.pic;
			ui.cover.alt = `${track.name} - ${track.artist}`;
		} else {
			ui.cover.src = "";
			ui.cover.alt = cfg.i18n.noCover;
		}

		// 重置封面旋转动画
		ui.cover.classList.remove("animate-spin-slow");
		void ui.cover.offsetWidth;
		ui.cover.classList.add("animate-spin-slow");
		ui.cover.style.animationPlayState = "paused";

		updateProgressUI(0, "0:00", "0:00");
	}

	// ── 播放列表虚拟滚动（绝对定位） ──────────────────────────
	function applyActiveStyle(el: HTMLElement, isActive: boolean): void {
		const overlay = el.querySelector(".item-active-overlay");
		const title = el.querySelector<HTMLElement>(".item-title");
		el.classList.toggle("bg-neutral-100", isActive);
		el.classList.toggle("dark:bg-white/10", isActive);
		overlay?.classList.toggle("hidden", !isActive);
		overlay?.classList.toggle("flex", isActive);
		if (title) title.style.color = isActive ? "var(--primary)" : "";
		if (isActive) {
			el.setAttribute("aria-current", "true");
			setItemPlaying(el, mgr.getState().isPlaying);
		} else {
			el.removeAttribute("aria-current");
		}
	}

	function createItemEl(idx: number): HTMLElement {
		const track = vs.playlist[idx];
		const clone = ui.itemTemplate.content.cloneNode(true) as DocumentFragment;
		const itemEl = mustQuery(clone, ".playlist-item");
		const img = mustQuery<HTMLImageElement>(clone, ".item-cover");
		const label = `${track.name} - ${track.artist}`;

		img.src = track.pic || "";
		img.alt = label;
		mustQuery(clone, ".item-title").innerText = track.name;
		mustQuery(clone, ".item-artist").innerText = track.artist;

		itemEl.dataset.index = String(idx);
		itemEl.setAttribute("role", "option");
		itemEl.setAttribute("aria-label", label);
		itemEl.onclick = () => mgr.playTrackByIndex(idx);

		itemEl.style.position = "absolute";
		itemEl.style.left = "0";
		itemEl.style.right = "0";
		itemEl.style.top = `${idx * ITEM_H}px`;
		itemEl.style.height = `${ITEM_H}px`;

		if (idx === vs.currentIndex) applyActiveStyle(itemEl, true);
		return itemEl;
	}

	function commitRange(): void {
		if (vs.playlist.length === 0 || !vs.drawerOpen) return;

		const container = ui.playlistContainer;
		const start = Math.max(
			0,
			Math.floor(container.scrollTop / ITEM_H) - OVERSCAN,
		);
		const end = Math.min(
			vs.playlist.length,
			Math.ceil((container.scrollTop + container.clientHeight) / ITEM_H) +
				OVERSCAN,
		);
		if (start === vs.renderedStart && end === vs.renderedEnd) return;

		const rendered = vs.renderedEls;
		let firstKept = Number.POSITIVE_INFINITY;
		for (const key of Object.keys(rendered)) {
			const idx = Number(key);
			if (idx < start || idx >= end) {
				rendered[idx].remove();
				delete rendered[idx];
			} else {
				firstKept = Math.min(firstKept, idx);
			}
		}
		// 保留下来的项是连续的一段，新项只会在它前面或后面，分别插入以保持 DOM 顺序
		const before = document.createDocumentFragment();
		const after = document.createDocumentFragment();
		for (let idx = start; idx < end; idx++) {
			if (rendered[idx]) continue;
			rendered[idx] = createItemEl(idx);
			(idx < firstKept ? before : after).appendChild(rendered[idx]);
		}
		container.prepend(before);
		container.append(after);

		vs.renderedStart = start;
		vs.renderedEnd = end;
	}

	function requestRangeUpdate(): void {
		if (vs.scrollRaf) return;
		vs.scrollRaf = requestAnimationFrame(() => {
			vs.scrollRaf = 0;
			commitRange();
		});
	}

	function setContainerHeight(): void {
		ui.playlistContainer.style.height = `${vs.playlist.length * ITEM_H}px`;
	}

	function renderPlaylist(playlist: Track[], currentIndex: number): void {
		vs.playlist = playlist;
		vs.currentIndex = currentIndex;
		vs.renderedStart = -1;
		vs.renderedEnd = -1;
		vs.renderedEls = {};
		vs.drawerOpen = ui.playlistDrawer.style.gridTemplateRows === "1fr";
		ui.playlistContainer.replaceChildren();
		if (vs.drawerOpen) {
			setContainerHeight();
			commitRange();
		}
	}

	function updatePlaylistActiveUI(currentIndex: number): void {
		const oldEl = vs.renderedEls[vs.currentIndex];
		vs.currentIndex = currentIndex;
		if (oldEl) applyActiveStyle(oldEl, false);

		if (currentIndex >= 0 && currentIndex < vs.playlist.length) {
			if (currentIndex < vs.renderedStart || currentIndex >= vs.renderedEnd) {
				ui.playlistContainer.scrollTop = currentIndex * ITEM_H;
				commitRange();
			}
			const el = vs.renderedEls[currentIndex];
			if (el) applyActiveStyle(el, true);
		}
	}

	// ── 歌词 ────────────────────────────────────────────────
	function renderLyricsUI(
		lyrics: LyricLine[] | undefined,
		status: string,
	): void {
		local.currentLrcIndex = -1;
		if (status === "loading") {
			ui.lrcContainer.replaceChildren(hintLine(cfg.i18n.loadingLyrics));
			return;
		}
		if (status === "failed") {
			ui.lrcContainer.replaceChildren(hintLine(cfg.i18n.failedLyrics));
			return;
		}
		if (!lyrics || lyrics.length === 0) {
			ui.lrcContainer.replaceChildren(hintLine(cfg.i18n.noLyrics, true));
			return;
		}
		ui.lrcContainer.replaceChildren(
			...lyrics.map((line, index) => {
				const lineEl = document.createElement("div");
				lineEl.className =
					"lrc-line transition-all duration-300 text-sm text-neutral-400 py-1 cursor-pointer hover:text-(--primary)";
				lineEl.innerText = line.text;
				lineEl.dataset.index = String(index);
				lineEl.setAttribute("role", "option");
				lineEl.setAttribute("aria-label", line.text);
				lineEl.onclick = () => mgr.seekToTime(line.time);
				return lineEl;
			}),
		);
	}

	function scrollToLyric(index: number, behavior: ScrollBehavior): void {
		const line = ui.lrcContainer.querySelector<HTMLElement>(
			`.lrc-line[data-index="${index}"]`,
		);
		if (!line) return;
		const top =
			line.offsetTop - ui.lrcContainer.clientHeight / 2 + line.offsetHeight / 2;
		ui.lrcContainer.scrollTo({ top, behavior });
	}

	function updateLrcHighlight(index: number): void {
		if (index === local.currentLrcIndex) return;
		local.currentLrcIndex = index;

		ui.lrcContainer.querySelectorAll(".lrc-line").forEach((line, i) => {
			const active = i === index;
			line.classList.toggle("text-(--primary)", active);
			line.classList.toggle("font-bold", active);
			line.classList.toggle("text-base", active);
			line.classList.toggle("text-neutral-400", !active);
			line.classList.toggle("text-sm", !active);
		});

		// 用户正在手动滚动歌词时不自动跟随
		if (index !== -1 && !local.isUserScrolling) {
			scrollToLyric(index, "smooth");
		}
	}

	// ── 管理器已初始化时（后挂载的组件）整体同步一次 ─────────────
	function syncAll(): void {
		const s = mgr.getState();
		if (!s.initialized) return;

		setLoading(false);
		if (s.playlist.length === 0) {
			ui.title.innerText = s.error || cfg.i18n.noSongs;
			return;
		}

		renderPlaylist(s.playlist, s.currentIndex);
		if (s.track) updateTrackUI(s.track);
		updatePlayStateUI(s.isPlaying);
		updateModeUI(s.playMode);
		updateVolumeUI(s.volume, s.isMuted);
		if (s.duration > 0) {
			updateProgressUI(s.progress, s.currentTimeStr, s.durationStr);
		}

		renderLyricsUI(s.lyrics, s.lyrics.length > 0 ? "loaded" : "none");
		if (s.currentLrcIndex >= 0) updateLrcHighlight(s.currentLrcIndex);

		if (
			s.track?.pic &&
			ui.cover.src &&
			ui.cover.complete &&
			ui.cover.naturalWidth > 0
		) {
			ui.cover.classList.remove("opacity-0");
		}
		ui.cover.style.animationPlayState = s.isPlaying ? "running" : "paused";
	}

	// ── 管理器广播的 fm:* 事件 ───────────────────────────────
	// 组件离开文档后（例如位于被 Swup 替换的容器里）自动解绑，避免监听越积越多
	const handlers: Array<[string, EventListener]> = [];
	function cleanup(): void {
		for (const [name, fn] of handlers) window.removeEventListener(name, fn);
		handlers.length = 0;
		clearTimeout(local.scrollTimeout);
	}
	function on(name: string, fn: (detail: any) => void): void {
		const listener: EventListener = (event) => {
			if (!widget.isConnected) {
				cleanup();
				return;
			}
			fn((event as CustomEvent).detail);
		};
		handlers.push([name, listener]);
		window.addEventListener(name, listener);
	}

	on("fm:init", (d) => {
		setLoading(false);
		if (d.playlist.length > 0) {
			renderPlaylist(d.playlist, 0);
			updateModeUI(d.playMode);
			updateVolumeUI(d.volume, d.isMuted);
		} else {
			ui.title.innerText = cfg.i18n.noSongs;
		}
	});
	on("fm:track", (d) => {
		updateTrackUI(d.track);
		updatePlaylistActiveUI(d.index);
	});
	on("fm:play-state", (d) => updatePlayStateUI(d.isPlaying));
	on("fm:time", (d) =>
		updateProgressUI(d.progress, d.currentTimeStr, d.durationStr),
	);
	on("fm:volume", (d) => updateVolumeUI(d.volume, d.isMuted));
	on("fm:mode", (d) => updateModeUI(d.playMode));
	on("fm:lyrics", (d) => renderLyricsUI(d.lyrics, d.status));
	on("fm:lrc-index", (d) => updateLrcHighlight(d.index));
	on("fm:error", (d) => {
		ui.title.innerText = d.message || cfg.i18n.error;
	});

	// ── 按钮 ────────────────────────────────────────────────
	ui.btnPlay.addEventListener("click", () => mgr.togglePlay());
	ui.btnNext.addEventListener("click", () => mgr.playNext());
	ui.btnPrev.addEventListener("click", () => mgr.playPrev());
	ui.btnRepeat.addEventListener("click", () => mgr.cyclePlayMode());
	ui.btnMute.addEventListener("click", () => mgr.toggleMute());

	ui.volContainer.addEventListener("click", (e) => {
		const rect = ui.volContainer.getBoundingClientRect();
		mgr.setVolume(
			Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
		);
	});
	ui.progressContainer.addEventListener("click", (e) => {
		const rect = ui.progressContainer.getBoundingClientRect();
		mgr.seek(Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1));
	});

	// ── 抽屉：歌词和播放列表同时只开一个 ───────────────────────
	function setLyricsOpen(open: boolean): void {
		setDrawerOpen(ui.lrcDrawer, open);
		setToggleActive(ui.btnLrc, open);
		ui.iconLrcOn.classList.toggle("hidden", !open);
		ui.iconLrcOff.classList.toggle("hidden", open);
	}
	function setPlaylistOpen(open: boolean): void {
		setDrawerOpen(ui.playlistDrawer, open);
		setToggleActive(ui.btnDrawer, open);
		vs.drawerOpen = open;
	}

	ui.btnLrc.addEventListener("click", () => {
		const open = ui.lrcDrawer.style.gridTemplateRows !== "1fr";
		if (open) setPlaylistOpen(false);
		setLyricsOpen(open);
	});

	ui.btnDrawer.addEventListener("click", () => {
		const open = ui.playlistDrawer.style.gridTemplateRows !== "1fr";
		if (open) setLyricsOpen(false);
		setPlaylistOpen(open);
		// 抽屉展开后再渲染，等过渡开始
		if (open && vs.playlist.length > 0) {
			requestAnimationFrame(() => {
				setContainerHeight();
				commitRange();
			});
		}
	});

	ui.playlistContainer.addEventListener("scroll", requestRangeUpdate);

	// ── 用户手动滚动歌词：3 秒无操作后回到当前行 ──────────────
	function onUserScroll(): void {
		local.isUserScrolling = true;
		clearTimeout(local.scrollTimeout);
		local.scrollTimeout = setTimeout(() => {
			local.isUserScrolling = false;
			const s = mgr.getState();
			if (s.currentLrcIndex >= 0) scrollToLyric(s.currentLrcIndex, "auto");
		}, 3000);
	}
	ui.lrcContainer.addEventListener("wheel", onUserScroll, { passive: true });
	ui.lrcContainer.addEventListener("touchstart", onUserScroll, {
		passive: true,
	});

	// ── 封面 ────────────────────────────────────────────────
	ui.cover.addEventListener("load", () =>
		ui.cover.classList.remove("opacity-0"),
	);
	ui.cover.addEventListener("error", () => ui.cover.classList.add("opacity-0"));

	// ── 首次挂载触发管理器初始化，后挂载的直接同步状态 ───────────
	if (mgr.getState().initialized) {
		syncAll();
	} else {
		setLoading(true);
		void mgr.init();
	}
}

/**
 * 初始化页面上所有尚未初始化的播放器组件。可重复调用（首次加载和每次换页后）。
 */
export function initMusicPlayerWidgets(): void {
	const mgr = window.__fireflyMusic;
	if (!mgr) return;

	for (const widget of document.querySelectorAll<HTMLElement>(
		WIDGET_SELECTOR,
	)) {
		if (widget.dataset[INIT_FLAG]) continue;
		let cfg: MusicViewConfig;
		try {
			cfg = JSON.parse(widget.dataset.musicView || "");
		} catch {
			continue;
		}
		widget.dataset[INIT_FLAG] = "1";
		try {
			initWidget(widget, mgr, cfg);
		} catch (error) {
			// 组件结构不完整时跳过，不影响其他组件
			console.warn(error);
		}
	}
}
