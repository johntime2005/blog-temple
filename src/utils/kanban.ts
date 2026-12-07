/**
 * Spine 看板娘：模型、头顶的对话气泡、表情菜单和 AI 聊天。
 *
 * 模板和样式在 src/components/features/SpineModel.astro，配置在 src/config/pioConfig.ts，
 * 聊天后端在 functions/api/kanban/chat.ts。
 *
 * 看板娘放在 Swup 容器之外，换页时这块 DOM 不会被替换，所以整页只初始化一次：
 * 模型、聊天记录和计时器都跨页面保留，换页只需要重新判断「这一页是不是文章」。
 * 只在桌面宽度下加载：等页面 load、浏览器空闲之后才去下载 Spine 运行时和模型，
 * 不跟首屏资源抢带宽。
 */
import type { KanbanEmotion } from "@/types/config";

/** SpineModel.astro 序列化进 data-config 的配置 */
export interface KanbanClientConfig {
	model: { skeleton: string; atlas: string };
	runtime: { js: string; css: string };
	viewport?: { x: number; y: number; width: number; height: number };
	/** 视口宽度不超过它时隐藏看板娘；0 表示不限制 */
	breakpoint: number;
	click: { animations: string[]; messages: string[] };
	emotions: { emotion: KanbanEmotion; animation: string; label: string }[];
	speech: {
		enable: boolean;
		lines: { text: string; emotion?: KanbanEmotion }[];
		interval: number;
		displayTime: number;
	};
	chat: {
		endpoint: string;
		articleComment: boolean;
		name: string;
		greeting: string;
		thinking: string;
		errors: { rateLimited: string; unavailable: string; network: string };
	} | null;
}

interface SpineTrackEntry {
	animation?: { name: string; duration: number };
}

interface SpineAnimationState {
	setAnimation(track: number, name: string, loop: boolean): SpineTrackEntry;
}

interface SpinePlayerInstance {
	animationState?: SpineAnimationState;
	skeleton?: { data?: { animations?: { name: string }[] } };
	setAnimation(name: string, loop?: boolean): void;
	play(): void;
	pause(): void;
}

type SpineRuntime = {
	SpinePlayer: new (
		element: HTMLElement,
		config: Record<string, unknown>,
	) => SpinePlayerInstance;
};

type KanbanWindow = Window & {
	spine?: SpineRuntime;
	__fireflyKanban?: Kanban;
};

interface ChatEntry {
	role: "user" | "assistant";
	text: string;
	/** 出错时的提示，不算进聊天历史 */
	error?: boolean;
}

type ChatResult =
	| { ok: true; text: string; emotion: KanbanEmotion }
	| { ok: false; error: string };

const STORAGE = {
	sleeping: "kanban:sleeping",
	transcript: "kanban:transcript",
	comments: "kanban:comments",
} as const;

/** 带给模型的聊天历史条数，与 functions/_lib/kanban.ts 的 LIMITS.historyTurns 一致 */
const HISTORY_TURNS = 8;
/** 本地保存的聊天记录条数 */
const TRANSCRIPT_LIMIT = 40;
/** 表情保持多久再回到待机 */
const EXPRESSION_HOLD = 4000;
/** 文章点评在气泡里停留的轮播周期数 */
const COMMENT_HOLD_ROUNDS = 2;

type StorageKind = "local" | "session";

/** 隐私模式下连访问 localStorage 本身都可能抛异常，统一在这里兜住 */
function getStorage(kind: StorageKind): Storage | null {
	try {
		return kind === "local" ? window.localStorage : window.sessionStorage;
	} catch {
		return null;
	}
}

function readJson<T>(kind: StorageKind, key: string, fallback: T): T {
	try {
		const raw = getStorage(kind)?.getItem(key);
		return raw ? (JSON.parse(raw) as T) : fallback;
	} catch {
		return fallback;
	}
}

function writeJson(kind: StorageKind, key: string, value: unknown): void {
	try {
		getStorage(kind)?.setItem(key, JSON.stringify(value));
	} catch {
		// 配额已满时不保存
	}
}

function loadScript(src: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const script = document.createElement("script");
		script.src = src;
		script.async = true;
		// Swup 换页时不要重跑它
		script.setAttribute("data-swup-ignore-script", "");
		script.onload = () => resolve();
		script.onerror = () => reject(new Error(`Failed to load ${src}`));
		document.head.appendChild(script);
	});
}

function loadStyle(href: string): void {
	if (document.querySelector("link[data-kanban-style]")) return;
	const link = document.createElement("link");
	link.rel = "stylesheet";
	link.href = href;
	link.dataset.kanbanStyle = "";
	document.head.appendChild(link);
}

function whenIdle(callback: () => void): void {
	const run = (): void => {
		if ("requestIdleCallback" in window) {
			window.requestIdleCallback(callback, { timeout: 3000 });
		} else {
			setTimeout(callback, 1000);
		}
	};
	if (document.readyState === "complete") run();
	else window.addEventListener("load", run, { once: true });
}

function shuffle<T>(items: T[]): T[] {
	const copy = [...items];
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[copy[i], copy[j]] = [copy[j], copy[i]];
	}
	return copy;
}

function pick<T>(items: T[]): T | undefined {
	return items[Math.floor(Math.random() * items.length)];
}

class Kanban {
	private readonly root: HTMLElement;
	private readonly config: KanbanClientConfig;
	private readonly media: MediaQueryList | null;
	private readonly speech: HTMLElement | null;
	private readonly speechText: HTMLElement | null;
	private readonly playerHost: HTMLElement | null;
	private readonly wakeButton: HTMLElement | null;
	private readonly expressions: HTMLElement | null;
	private readonly chatPanel: HTMLElement | null;
	private readonly chatLog: HTMLElement | null;
	private readonly chatForm: HTMLFormElement | null;
	private readonly chatInput: HTMLTextAreaElement | null;
	private readonly chatSend: HTMLButtonElement | null;

	private player: SpinePlayerInstance | null = null;
	private animations = new Set<string>();
	private booting = false;
	private sleeping: boolean;
	private speechTimer: ReturnType<typeof setTimeout> | undefined;
	private expressionTimer: ReturnType<typeof setTimeout> | undefined;
	private lineQueue: { text: string; emotion?: KanbanEmotion }[] = [];
	private transcript: ChatEntry[];
	private chatBusy = false;
	private composing = false;
	/** 每次换页加一，用来丢弃上一页还没返回的文章点评 */
	private pageToken = 0;
	/** 接口不可用（本地开发、没开 AI、额度用完）时，本次访问不再请求文章点评 */
	private commentsDisabled = false;

	constructor(root: HTMLElement, config: KanbanClientConfig) {
		this.root = root;
		this.config = config;
		this.media =
			config.breakpoint > 0
				? window.matchMedia(`(min-width: ${config.breakpoint + 1}px)`)
				: null;
		this.speech = root.querySelector(".kanban-speech");
		this.speechText = root.querySelector(".kanban-speech-text");
		this.playerHost = root.querySelector(".kanban-player");
		this.wakeButton = document.getElementById("kanban-wake");
		this.expressions = root.querySelector(".kanban-expressions");
		this.chatPanel = root.querySelector(".kanban-chat");
		this.chatLog = root.querySelector(".kanban-chat-log");
		this.chatForm = root.querySelector(".kanban-chat-form");
		this.chatInput = root.querySelector(".kanban-chat-form textarea");
		this.chatSend = root.querySelector(".kanban-chat-form button");
		this.sleeping = readJson("local", STORAGE.sleeping, false);
		this.transcript = readJson<ChatEntry[]>("session", STORAGE.transcript, []);

		this.bindEvents();
		this.media?.addEventListener("change", () => this.updateVisibility());
		this.updateVisibility();
	}

	// ── 显示、隐藏与休眠 ──────────────────────────────────

	private get wideEnough(): boolean {
		return this.media?.matches ?? true;
	}

	private updateVisibility(): void {
		const show = this.wideEnough && !this.sleeping;
		this.root.hidden = !show;
		if (this.wakeButton)
			this.wakeButton.hidden = !(this.wideEnough && this.sleeping);
		if (!show) {
			this.stopSpeech();
			this.closePanels();
			this.player?.pause();
			return;
		}
		if (this.player) {
			this.player.play();
			this.scheduleSpeech(this.config.speech.interval);
		} else {
			whenIdle(() => void this.boot());
		}
	}

	private setSleeping(sleeping: boolean): void {
		this.sleeping = sleeping;
		writeJson("local", STORAGE.sleeping, sleeping);
		this.updateVisibility();
		if (!sleeping) this.wakeButton?.blur();
	}

	// ── 加载模型 ──────────────────────────────────────────

	private async boot(): Promise<void> {
		if (this.player || this.booting || this.root.hidden || !this.playerHost) {
			return;
		}
		this.booting = true;
		const w = window as KanbanWindow;
		try {
			loadStyle(this.config.runtime.css);
			if (!w.spine?.SpinePlayer) await loadScript(this.config.runtime.js);
			const runtime = w.spine;
			if (!runtime?.SpinePlayer) throw new Error("Spine runtime unavailable");
			const player = await new Promise<SpinePlayerInstance>(
				(resolve, reject) => {
					new runtime.SpinePlayer(this.playerHost as HTMLElement, {
						skeleton: this.config.model.skeleton,
						atlas: this.config.model.atlas,
						animation: "idle",
						backgroundColor: "#00000000",
						alpha: true,
						premultipliedAlpha: false,
						showControls: false,
						showLoading: false,
						defaultMix: 0.25,
						...(this.config.viewport && {
							viewport: {
								...this.config.viewport,
								padLeft: 0,
								padRight: 0,
								padTop: 0,
								padBottom: 0,
								transitionTime: 0,
							},
						}),
						success: (instance: SpinePlayerInstance) => resolve(instance),
						error: (_player: unknown, reason: string) =>
							reject(new Error(reason)),
					});
				},
			);
			this.player = player;
			for (const animation of player.skeleton?.data?.animations ?? []) {
				this.animations.add(animation.name);
			}
			this.root.classList.add("is-ready");
			// 加载期间窗口被缩窄或者休眠了：先停住，等重新显示时再播放
			if (this.root.hidden) player.pause();
			this.onPageView();
		} catch (err) {
			// 加载失败就不显示看板娘，不给访客看报错
			console.warn("[kanban] failed to load the Spine model:", err);
			this.root.hidden = true;
		} finally {
			this.booting = false;
		}
	}

	// ── 表情 ──────────────────────────────────────────────

	private play(animation: string, hold = EXPRESSION_HOLD): void {
		const player = this.player;
		if (!player || !this.animations.has(animation)) return;
		clearTimeout(this.expressionTimer);
		// 用循环播放来「保持」表情：有的表情动画时长为 0，单次播放会一闪而过
		const state = player.animationState;
		if (state) state.setAnimation(0, animation, true);
		else player.setAnimation(animation, true);
		if (animation === "idle") return;
		this.expressionTimer = setTimeout(() => {
			if (state) state.setAnimation(0, "idle", true);
			else player.setAnimation("idle", true);
		}, hold);
	}

	private express(emotion: KanbanEmotion = "idle", hold?: number): void {
		const mapped = this.config.emotions.find(
			(item) => item.emotion === emotion,
		);
		this.play(mapped?.animation ?? "idle", hold);
	}

	private poke(): void {
		if (!this.player) return;
		const animation = pick(
			this.config.click.animations.filter((name) => this.animations.has(name)),
		);
		if (animation) this.play(animation);
		const message = pick(this.config.click.messages);
		if (message) this.say(message);
	}

	// ── 对话气泡 ──────────────────────────────────────────

	/**
	 * 在气泡里说一句话并换上对应的表情。
	 * rounds：这句话停留几个轮播周期，之后换下一句台词
	 */
	private say(text: string, emotion?: KanbanEmotion, rounds = 1): void {
		if (!this.speech || !this.speechText) return;
		this.speechText.textContent = text;
		this.speech.hidden = false;
		// 重新触发出现动画
		this.speech.classList.remove("is-new");
		void this.speech.offsetWidth;
		this.speech.classList.add("is-new");
		if (emotion) this.express(emotion);
		const { enable, interval, displayTime } = this.config.speech;
		if (enable) {
			this.scheduleSpeech(interval * rounds);
		} else {
			clearTimeout(this.speechTimer);
			this.speechTimer = setTimeout(() => {
				if (this.speech) this.speech.hidden = true;
			}, displayTime);
		}
	}

	private nextLine(): void {
		const { enable, lines } = this.config.speech;
		if (!enable || lines.length === 0) return;
		if (this.lineQueue.length === 0) this.lineQueue = shuffle(lines);
		const line = this.lineQueue.shift();
		if (line) this.say(line.text, line.emotion ?? "idle");
	}

	private scheduleSpeech(delay: number): void {
		clearTimeout(this.speechTimer);
		if (!this.config.speech.enable || this.root.hidden) return;
		this.speechTimer = setTimeout(() => {
			// 标签页在后台、或者正在聊天时不换台词，稍后再看
			if (document.hidden || this.isChatOpen()) {
				this.scheduleSpeech(this.config.speech.interval);
			} else {
				this.nextLine();
			}
		}, delay);
	}

	private stopSpeech(): void {
		clearTimeout(this.speechTimer);
	}

	// ── 文章点评 ──────────────────────────────────────────

	/** 首次加载和每次换页后调用：文章页先让 AI 说一句，其他页面轮播台词 */
	onPageView(): void {
		if (!this.player || this.root.hidden) return;
		const token = ++this.pageToken;
		const article = document.querySelector("[data-kanban-article]");
		const chat = this.config.chat;
		if (!article || !chat?.articleComment || this.commentsDisabled) {
			this.nextLine();
			return;
		}

		const path = location.pathname;
		const cache = readJson<
			Record<string, { text: string; emotion: KanbanEmotion }>
		>("session", STORAGE.comments, {});
		const cached = cache[path];
		if (cached) {
			this.say(cached.text, cached.emotion, COMMENT_HOLD_ROUNDS);
			return;
		}

		// 模型通常一两秒就回来，慢的时候先说一句「让我想想」
		const slow = setTimeout(() => {
			if (token === this.pageToken) this.say(chat.thinking, "idle");
		}, 800);
		void this.request({ intent: "summary", path }).then((result) => {
			clearTimeout(slow);
			if (token !== this.pageToken) return;
			if (result.ok) {
				cache[path] = { text: result.text, emotion: result.emotion };
				writeJson("session", STORAGE.comments, cache);
				this.say(result.text, result.emotion, COMMENT_HOLD_ROUNDS);
				return;
			}
			// 只有限流和模型偶尔出错值得下一页再试；接口不存在（本地开发、预览环境）、
			// 没开 AI、额度用完或网络不通时，本次访问不再请求文章点评
			if (
				!["rate_limited", "upstream_error", "upstream_timeout"].includes(
					result.error,
				)
			) {
				this.commentsDisabled = true;
			}
			this.nextLine();
		});
	}

	// ── 聊天 ──────────────────────────────────────────────

	private async request(body: Record<string, unknown>): Promise<ChatResult> {
		const chat = this.config.chat;
		if (!chat) return { ok: false, error: "unavailable" };
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 30_000);
		try {
			const response = await fetch(chat.endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
				credentials: "omit",
				cache: "no-store",
				signal: controller.signal,
			});
			const data = (await response.json().catch(() => ({}))) as {
				text?: unknown;
				emotion?: unknown;
				error?: unknown;
			};
			if (response.ok && typeof data.text === "string" && data.text.trim()) {
				const emotion = this.config.emotions.some(
					(e) => e.emotion === data.emotion,
				)
					? (data.emotion as KanbanEmotion)
					: "idle";
				return { ok: true, text: data.text, emotion };
			}
			return {
				ok: false,
				error:
					typeof data.error === "string"
						? data.error
						: `http_${response.status}`,
			};
		} catch {
			return { ok: false, error: "network" };
		} finally {
			clearTimeout(timer);
		}
	}

	private isChatOpen(): boolean {
		return !!this.chatPanel && !this.chatPanel.hidden;
	}

	private renderTranscript(): void {
		const chat = this.config.chat;
		if (!this.chatLog || !chat) return;
		const entries: ChatEntry[] =
			this.transcript.length > 0
				? this.transcript
				: [{ role: "assistant", text: chat.greeting }];
		this.chatLog.replaceChildren(
			...entries.map((entry) => {
				const item = document.createElement("li");
				item.className = "kanban-chat-message";
				item.dataset.role = entry.role;
				if (entry.error) item.dataset.error = "";
				item.textContent = entry.text;
				return item;
			}),
		);
		if (this.chatBusy) {
			const typing = document.createElement("li");
			typing.className = "kanban-chat-message is-typing";
			typing.dataset.role = "assistant";
			typing.setAttribute("aria-label", chat.thinking);
			typing.append(...[0, 1, 2].map(() => document.createElement("span")));
			this.chatLog.append(typing);
		}
		this.chatLog.scrollTop = this.chatLog.scrollHeight;
	}

	private remember(entry: ChatEntry): void {
		this.transcript.push(entry);
		if (this.transcript.length > TRANSCRIPT_LIMIT) {
			this.transcript.splice(0, this.transcript.length - TRANSCRIPT_LIMIT);
		}
		writeJson("session", STORAGE.transcript, this.transcript);
		this.renderTranscript();
	}

	private updateChatForm(): void {
		if (!this.chatSend || !this.chatInput) return;
		this.chatSend.disabled = this.chatBusy || !this.chatInput.value.trim();
		this.chatForm?.setAttribute("aria-busy", String(this.chatBusy));
	}

	private openChat(): void {
		if (!this.chatPanel || !this.config.chat) return;
		this.closeExpressions();
		this.chatPanel.hidden = false;
		this.root.classList.add("is-chatting");
		this.setExpanded("chat", true);
		this.renderTranscript();
		this.updateChatForm();
		this.chatInput?.focus({ preventScroll: true });
	}

	private closeChat(): void {
		if (!this.chatPanel || this.chatPanel.hidden) return;
		this.chatPanel.hidden = true;
		this.root.classList.remove("is-chatting");
		this.setExpanded("chat", false);
	}

	private async sendChat(): Promise<void> {
		const chat = this.config.chat;
		const text = this.chatInput?.value.trim() ?? "";
		if (!chat || !text || this.chatBusy) return;
		if (this.chatInput) this.chatInput.value = "";

		const history = this.transcript
			.filter((entry) => !entry.error)
			.slice(-HISTORY_TURNS)
			.map(({ role, text: content }) => ({ role, text: content }));
		this.remember({ role: "user", text });
		this.chatBusy = true;
		this.updateChatForm();
		this.renderTranscript();

		const article = document.querySelector("[data-kanban-article]");
		const result = await this.request({
			intent: "chat",
			message: text,
			history,
			...(article && { path: location.pathname }),
		});

		this.chatBusy = false;
		if (result.ok) {
			this.remember({ role: "assistant", text: result.text });
			this.say(result.text, result.emotion);
		} else {
			const message =
				result.error === "rate_limited"
					? chat.errors.rateLimited
					: result.error === "network"
						? chat.errors.network
						: chat.errors.unavailable;
			this.remember({ role: "assistant", text: message, error: true });
			this.say(message, "sad");
		}
		this.updateChatForm();
		if (this.isChatOpen()) this.chatInput?.focus({ preventScroll: true });
	}

	// ── 菜单 ──────────────────────────────────────────────

	private setExpanded(action: string, expanded: boolean): void {
		this.root
			.querySelector(`[data-kanban-action="${action}"]`)
			?.setAttribute("aria-expanded", String(expanded));
	}

	private toggleExpressions(): void {
		if (!this.expressions) return;
		const open = this.expressions.hidden;
		if (open) this.closeChat();
		this.expressions.hidden = !open;
		this.setExpanded("expressions", open);
		if (open) {
			this.expressions.querySelector<HTMLElement>("button")?.focus({
				preventScroll: true,
			});
		}
	}

	private closeExpressions(): void {
		if (!this.expressions || this.expressions.hidden) return;
		this.expressions.hidden = true;
		this.setExpanded("expressions", false);
	}

	private closePanels(): void {
		this.closeChat();
		this.closeExpressions();
	}

	private bindEvents(): void {
		this.root.addEventListener("click", (event) => {
			const target = event.target as HTMLElement;
			const action = target.closest<HTMLElement>("[data-kanban-action]")
				?.dataset.kanbanAction;
			if (action === "poke") this.poke();
			else if (action === "expressions") this.toggleExpressions();
			else if (action === "chat")
				this.isChatOpen() ? this.closeChat() : this.openChat();
			else if (action === "close-chat") this.closeChat();
			else if (action === "sleep") this.setSleeping(true);
			else if (action === "speech") {
				if (this.config.chat) this.openChat();
				else this.nextLine();
			}

			const emotion =
				target.closest<HTMLElement>("[data-emotion]")?.dataset.emotion;
			if (emotion) {
				this.express(emotion as KanbanEmotion, EXPRESSION_HOLD + 2000);
				this.closeExpressions();
			}
		});

		this.wakeButton?.addEventListener("click", () => this.setSleeping(false));

		this.chatForm?.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.sendChat();
		});
		this.chatInput?.addEventListener("input", () => this.updateChatForm());
		this.chatInput?.addEventListener("compositionstart", () => {
			this.composing = true;
		});
		this.chatInput?.addEventListener("compositionend", () => {
			this.composing = false;
		});
		this.chatInput?.addEventListener("keydown", (event) => {
			// Enter 发送，Shift+Enter 换行；输入法选字时的 Enter 不算
			if (
				event.key === "Enter" &&
				!event.shiftKey &&
				!event.isComposing &&
				!this.composing
			) {
				event.preventDefault();
				this.chatForm?.requestSubmit();
			}
		});

		this.root.addEventListener("keydown", (event) => {
			if (event.key === "Escape") this.closePanels();
		});
		// 点到看板娘以外的地方就收起面板
		document.addEventListener("pointerdown", (event) => {
			if (!this.root.contains(event.target as Node)) this.closePanels();
		});

		document.addEventListener("visibilitychange", () => {
			if (!document.hidden && this.player && !this.root.hidden) {
				this.scheduleSpeech(this.config.speech.interval);
			}
		});
		// Swup 4 只派发 swup:<hook> 形式的事件
		document.addEventListener("swup:page:view", () => this.onPageView());
	}
}

/** 由 SpineModel.astro 调用；重复调用无副作用 */
export function initKanban(): void {
	const w = window as KanbanWindow;
	if (w.__fireflyKanban) return;
	const root = document.getElementById("kanban");
	const raw = root?.dataset.config;
	if (!root || !raw) return;
	let config: KanbanClientConfig;
	try {
		config = JSON.parse(raw) as KanbanClientConfig;
	} catch {
		return;
	}
	w.__fireflyKanban = new Kanban(root, config);
}
