(() => {
	// 单例模式：检查是否已经初始化过
	if (window.mermaidInitialized) {
		return;
	}

	window.mermaidInitialized = true;

	// 记录当前主题状态，避免不必要的重新渲染
	let currentTheme = null;
	let isRendering = false; // 防止并发渲染
	let renderPending = false; // 渲染进行中又收到的请求，结束后补渲染一次
	let mermaidReady = false; // initializeMermaid() 配置好 Mermaid 之后才允许渲染
	let renderGeneration = 0; // 每次换页开始时加一，进行中的渲染发现它变了就停下
	let leavingPage = false; // 从换页开始到新内容换上为止，不渲染即将被换下的图
	let retryCount = 0;
	const MAX_RETRIES = 3;
	const RETRY_DELAY = 1000; // 1秒
	const MAX_RENDER_ATTEMPTS = 3; // 单张图的渲染尝试次数

	// 渲染结果按「主题 + 源码」缓存，换页回来或切回之前的主题时直接复用，不再重新渲染
	const svgCache = new Map();
	const SVG_CACHE_LIMIT = 30;
	const LOADING_HTML =
		'<div class="mermaid-loading">Rendering diagram...</div>';

	// 已初始化 pan-zoom 的图表容器。svg-pan-zoom 把每个实例记在全局列表里，
	// 换页后不销毁的话，被换下的整页 DOM 会一直留在内存里
	const panZoomContainers = new Set();

	// svg-pan-zoom 自定义事件处理器：
	// 阻止所有 touch 事件避免与原生滚动冲突，仅通过 pointer 事件处理鼠标拖拽
	const panZoomCustomEvents = {
		haltEventListeners: [
			"touchstart",
			"touchend",
			"touchmove",
			"touchleave",
			"touchcancel",
			"pointerdown",
			"pointermove",
			"pointerup",
			"pointerleave",
			"pointercancel",
			"mousedown",
			"mousemove",
			"mouseup",
			"mouseleave",
			"mousewheel",
			"wheel",
			"DOMMouseScroll",
		],
		init(options) {
			const instance = options.instance;

			const onPointerDown = (event) => {
				if (event.pointerType === "touch") return;
				if (event.button === 0) {
					instance.handleMouseDown(event);
				}
			};
			const onPointerMove = (event) => {
				if (event.pointerType === "touch") return;
				instance.handleMouseMove(event);
			};
			const onPointerUp = (event) => {
				if (event.pointerType === "touch") return;
				instance.handleMouseUp(event);
			};

			const target = options.svgElement;
			target.addEventListener("pointerdown", onPointerDown);
			target.addEventListener("pointermove", onPointerMove);
			target.addEventListener("pointerup", onPointerUp);
			target.addEventListener("pointerleave", onPointerUp);
			target.addEventListener("pointercancel", onPointerUp);

			instance._customListeners = {
				target,
				onPointerDown,
				onPointerMove,
				onPointerUp,
			};
		},
		destroy(options) {
			const l = options.instance._customListeners;
			if (!l) return;
			l.target.removeEventListener("pointerdown", l.onPointerDown);
			l.target.removeEventListener("pointermove", l.onPointerMove);
			l.target.removeEventListener("pointerup", l.onPointerUp);
			l.target.removeEventListener("pointerleave", l.onPointerUp);
			l.target.removeEventListener("pointercancel", l.onPointerUp);
		},
	};

	// 检查主题是否真的发生了变化
	function hasThemeChanged() {
		const isDark = document.documentElement.classList.contains("dark");
		const newTheme = isDark ? "dark" : "default";

		if (currentTheme !== newTheme) {
			currentTheme = newTheme;
			return true;
		}
		return false;
	}

	// 等待 Mermaid 库加载完成
	function waitForMermaid(timeout = 10000) {
		return new Promise((resolve, reject) => {
			const startTime = Date.now();

			function check() {
				if (window.mermaid && typeof window.mermaid.initialize === "function") {
					resolve(window.mermaid);
				} else if (Date.now() - startTime > timeout) {
					reject(new Error("Mermaid library failed to load within timeout"));
				} else {
					setTimeout(check, 100);
				}
			}

			check();
		});
	}

	// 设置 MutationObserver 监听 html 元素的 class 属性变化
	function setupMutationObserver() {
		const observer = new MutationObserver((mutations) => {
			mutations.forEach((mutation) => {
				if (
					mutation.type === "attributes" &&
					mutation.attributeName === "class"
				) {
					// 检查是否是 dark 类的变化
					const target = mutation.target;
					const wasDark = mutation.oldValue
						? mutation.oldValue.includes("dark")
						: false;
					const isDark = target.classList.contains("dark");

					if (wasDark !== isDark) {
						if (hasThemeChanged()) {
							// 延迟渲染，避免主题切换时的闪烁
							setTimeout(() => renderMermaidDiagrams(), 150);
						}
					}
				}
			});
		});

		// 开始观察 html 元素的 class 属性变化
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["class"],
			attributeOldValue: true,
		});
	}

	// 设置其他事件监听器
	function setupEventListeners() {
		// 监听页面切换
		document.addEventListener("astro:page-load", () => {
			// 重新初始化主题状态
			currentTheme = null;
			retryCount = 0; // 重置重试计数
			if (hasThemeChanged()) {
				setTimeout(() => renderMermaidDiagrams(), 100);
			}
		});

		// 换页一开始就停止渲染：离场动画期间旧内容还在文档里，接着渲染会把换页拖慢好几秒。
		// 新内容换上后，新页面的 astro:page-load 会重新开始渲染
		document.addEventListener("swup:visit:start", () => {
			renderGeneration++;
			leavingPage = true;
		});

		document.addEventListener("swup:content:replace", () => {
			leavingPage = false;
			// 被换下的图表容器已经不在文档里，销毁它们的 pan-zoom 实例
			for (const container of panZoomContainers) {
				if (!container.isConnected) {
					destroyPanZoom(container);
				}
			}
		});

		// 换页被取消。又点了别的链接时，Swup 会先取消当前这次再开始新的换页；
		// 如果之后没有新的换页，就接着渲染当前页
		document.addEventListener("swup:visit:abort", () => {
			leavingPage = false;
			setTimeout(() => renderMermaidDiagrams(), 100);
		});

		// 页面重新可见时补渲染。已按当前主题渲染好的图会被跳过，只处理之前失败或还没渲染的图
		document.addEventListener("visibilitychange", () => {
			if (!document.hidden) {
				setTimeout(() => renderMermaidDiagrams(), 200);
			}
		});

		// 密码保护的文章（EncryptedContent）解密后才把图表插进页面，那时 astro:page-load 早已触发过，
		// 解密完成时会派发 password:decrypted，在这里补一次渲染。Mermaid 还没加载完时不用管，
		// initializeMermaid() 加载完成后会渲染页面上的全部图表
		document.addEventListener("password:decrypted", () => {
			if (!mermaidReady) return;
			retryCount = 0;
			renderMermaidDiagrams();
		});
	}

	async function initializeMermaid() {
		try {
			await waitForMermaid();

			// 初始化 Mermaid 配置
			window.mermaid.initialize({
				startOnLoad: false,
				theme: "default",
				themeVariables: {
					fontFamily: "inherit",
					fontSize: "16px",
				},
				securityLevel: "loose",
				// 添加错误处理配置
				errorLevel: "warn",
				logLevel: "error",
			});
			mermaidReady = true;

			// 渲染所有 Mermaid 图表
			await renderMermaidDiagrams();
		} catch (error) {
			console.error("Failed to initialize Mermaid:", error);
			// 如果初始化失败，尝试重新加载
			if (retryCount < MAX_RETRIES) {
				retryCount++;
				setTimeout(() => initializeMermaid(), RETRY_DELAY * retryCount);
			}
		}
	}

	function sleep(ms) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	// 渲染一张图，失败返回 null，由调用方决定是否重试
	async function renderSvg(code, idSuffix) {
		const id = `mermaid-${Date.now()}-${idSuffix}`;
		try {
			const { svg } = await window.mermaid.render(id, code);
			return { id, svg };
		} catch (error) {
			console.warn(`Mermaid rendering attempt failed (${idSuffix}):`, error);
			return null;
		}
	}

	async function renderMermaidDiagrams() {
		// 防止并发渲染。正在渲染时不能直接丢掉这次请求：它可能是为了刚插进页面的图表
		// （比如密码文章解密后）或刚切换的主题，先记下来，本轮结束后再渲染一次
		if (isRendering) {
			renderPending = true;
			return;
		}

		// initializeMermaid() 等 Mermaid 和 svg-pan-zoom 都加载完、配置好之后会渲染页面上的全部图表，
		// 在那之前不渲染：提前渲染的图拿不到 pan-zoom，Mermaid 的配置也可能在渲染途中被它重置
		if (!mermaidReady) {
			return;
		}

		// 正在换页，即将被换下的图不用渲染，新页面的 astro:page-load 会重新开始
		if (leavingPage) {
			return;
		}

		isRendering = true;
		const generation = renderGeneration;
		const isStale = () => leavingPage || generation !== renderGeneration;

		try {
			if (!document.querySelector(".mermaid[data-mermaid-code]")) {
				return;
			}

			// 延迟检测主题，确保 DOM 已经更新
			await sleep(100);
			if (isStale()) {
				return;
			}

			const htmlElement = document.documentElement;
			const isDark = htmlElement.classList.contains("dark");
			const theme = isDark ? "dark" : "default";

			// 已按当前主题渲染好的图不再重渲染：切回标签页、解密后补渲染时只处理新插入的图，
			// 也不会重置这些图的缩放状态。上面等待期间可能已经换页，所以在这里才取页面上的图表。
			// 空的 mermaid 代码块不处理，和以前一样留空
			let queue = Array.from(
				document.querySelectorAll(".mermaid[data-mermaid-code]"),
			).filter(
				(element) =>
					element.getAttribute("data-mermaid-code").trim() !== "" &&
					element.getAttribute("data-mermaid-theme") !== theme,
			);

			if (queue.length === 0) {
				return;
			}

			// 更新 Mermaid 主题（只需要更新一次）
			window.mermaid.initialize({
				startOnLoad: false,
				theme: theme,
				themeVariables: {
					fontFamily: "inherit",
					fontSize: "16px",
					// 强制应用主题变量
					primaryColor: isDark ? "#ffffff" : "#000000",
					primaryTextColor: isDark ? "#ffffff" : "#000000",
					primaryBorderColor: isDark ? "#ffffff" : "#000000",
					lineColor: isDark ? "#ffffff" : "#000000",
					secondaryColor: isDark ? "#333333" : "#f0f0f0",
					tertiaryColor: isDark ? "#555555" : "#e0e0e0",
				},
				securityLevel: "loose",
				errorLevel: "warn",
				logLevel: "error",
			});

			// 还没有图的先统一显示加载状态，免得排在后面的图轮到之前一直露着源码。
			// 切换主题时已有的图保留旧主题的版本，轮到时再替换
			for (const element of queue) {
				if (!element.querySelector("svg")) {
					element.innerHTML = LOADING_HTML;
				}
			}

			// 逐张渲染，每张之间让出主线程。一次性渲染整页的图表会形成长达数秒的长任务，
			// 期间页面无法滚动、点击，也无法换页。渲染失败的图先跳过，
			// 等这一轮其他的图都渲染完，再隔一会儿重试，不拖住后面的图
			for (
				let attempt = 1;
				attempt <= MAX_RENDER_ATTEMPTS && queue.length > 0;
				attempt++
			) {
				if (attempt > 1) {
					await sleep(500 * (attempt - 1));
				}

				const failed = [];
				for (const [index, element] of queue.entries()) {
					// 已经开始换页，剩下的图留给新页面（或回到这一页时）再渲染
					if (isStale()) {
						return;
					}

					// 图已经不在文档里（比如解密后被替换），跳过
					if (!element.isConnected) {
						continue;
					}

					const code = element.getAttribute("data-mermaid-code");

					// 这张图要重新渲染，先销毁它旧的 pan-zoom 实例
					destroyPanZoom(element.closest(".mermaid-diagram-container"));

					// 缓存的 SVG 还在页面上（同一页有两张相同的图）时重新渲染，避免 id 重复
					const cacheKey = `${theme}\n${code}`;
					let result = svgCache.get(cacheKey);
					if (!result || document.getElementById(result.id)) {
						// 显示加载状态
						element.innerHTML = LOADING_HTML;
						result = await renderSvg(code, `${index}-${attempt}`);
						if (result) {
							svgCache.set(cacheKey, result);
							if (svgCache.size > SVG_CACHE_LIMIT) {
								svgCache.delete(svgCache.keys().next().value);
							}
						}
					}

					if (result) {
						element.innerHTML = result.svg;

						// 添加响应式支持
						const svgElement = element.querySelector("svg");
						if (svgElement) {
							svgElement.setAttribute("width", "100%");
							svgElement.removeAttribute("height");
							svgElement.style.maxWidth = "100%";
							svgElement.style.height = "auto";

							// 强制应用样式
							svgElement.style.filter = isDark
								? "brightness(0.9) contrast(1.1)"
								: "none";
						}

						element.setAttribute("data-mermaid-theme", theme);

						// 每渲染好一张就初始化它的 pan-zoom，不留到最后一起做
						initPanZoom();
					} else {
						failed.push(element);
					}

					// 让出主线程，两张图之间的输入、滚动和换页可以先得到处理
					await sleep(0);
				}
				queue = failed;
			}

			// 重试几次仍然失败的图显示错误提示
			for (const element of queue) {
				console.error(
					`Failed to render Mermaid diagram after ${MAX_RENDER_ATTEMPTS} attempts`,
				);
				element.innerHTML = `
					<div class="mermaid-error">
						<p>Failed to render diagram after ${MAX_RENDER_ATTEMPTS} attempts.</p>
						<button onclick="location.reload()" style="margin-top: 8px; padding: 4px 8px; background: var(--primary); color: white; border: none; border-radius: 4px; cursor: pointer;">
							Retry Page
						</button>
					</div>
				`;
			}

			retryCount = 0; // 重置重试计数
		} catch (error) {
			console.error("Error in renderMermaidDiagrams:", error);

			// 如果渲染失败，尝试重新渲染
			if (retryCount < MAX_RETRIES) {
				retryCount++;
				setTimeout(() => renderMermaidDiagrams(), RETRY_DELAY * retryCount);
			}
		} finally {
			isRendering = false;
			if (renderPending) {
				renderPending = false;
				setTimeout(() => renderMermaidDiagrams(), 0);
			}
		}
	}

	// 初始化主题状态
	function initializeThemeState() {
		const isDark = document.documentElement.classList.contains("dark");
		currentTheme = isDark ? "dark" : "default";
	}

	// 加载 Mermaid 库
	async function loadMermaid() {
		if (typeof window.mermaid !== "undefined") {
			return Promise.resolve();
		}

		return new Promise((resolve, reject) => {
			const script = document.createElement("script");
			script.src =
				"https://cdnjs.cloudflare.com/ajax/libs/mermaid/11.12.0/mermaid.min.js";

			script.onload = () => {
				console.log("Mermaid library loaded successfully");
				resolve();
			};

			script.onerror = (error) => {
				console.error("Failed to load Mermaid library:", error);
				// 尝试备用 CDN
				const fallbackScript = document.createElement("script");
				fallbackScript.src =
					"https://unpkg.com/mermaid@11.12.0/dist/mermaid.min.js";

				fallbackScript.onload = () => {
					console.log("Mermaid library loaded from fallback CDN");
					resolve();
				};

				fallbackScript.onerror = () => {
					reject(
						new Error(
							"Failed to load Mermaid from both primary and fallback CDNs",
						),
					);
				};

				document.head.appendChild(fallbackScript);
			};

			document.head.appendChild(script);
		});
	}

	// 加载 svg-pan-zoom 库
	async function loadSvgPanZoom() {
		if (typeof window.svgPanZoom !== "undefined") {
			return Promise.resolve();
		}

		return new Promise((resolve, _reject) => {
			const script = document.createElement("script");
			script.src =
				"https://unpkg.com/svg-pan-zoom@3.6.2/dist/svg-pan-zoom.min.js";
			script.onload = () => {
				resolve();
			};

			script.onerror = () => {
				// 尝试备用 CDN
				const fallbackScript = document.createElement("script");
				fallbackScript.src =
					"https://cdn.jsdelivr.net/npm/svg-pan-zoom@3.6.2/dist/svg-pan-zoom.min.js";

				fallbackScript.onload = () => {
					resolve();
				};

				fallbackScript.onerror = () => {
					console.warn(
						"Failed to load svg-pan-zoom, pan/zoom features will be unavailable",
					);
					resolve(); // 不阻塞，只是功能降级
				};

				document.head.appendChild(fallbackScript);
			};

			document.head.appendChild(script);
		});
	}

	// 销毁一个图表容器的 pan-zoom 实例和控制栏
	function destroyPanZoom(container) {
		if (!container?.hasAttribute("data-panzoom-init")) {
			return;
		}
		if (container._panZoomInstance) {
			try {
				container._panZoomInstance.destroy();
			} catch (_e) {
				// 忽略销毁错误
			}
			container._panZoomInstance = null;
		}
		// 移除控制栏 DOM
		const controls = container.querySelector(".mermaid-controls");
		if (controls) {
			controls.remove();
		}
		container.removeAttribute("data-panzoom-init");
		panZoomContainers.delete(container);
	}

	// 初始化 pan-zoom 功能
	function initPanZoom() {
		if (typeof window.svgPanZoom !== "function") {
			return;
		}

		const containers = document.querySelectorAll(".mermaid-diagram-container");

		containers.forEach((container) => {
			if (container.hasAttribute("data-panzoom-init")) {
				return;
			}

			const svgElement = container.querySelector(".mermaid svg");
			if (!svgElement) {
				return;
			}

			// svg-pan-zoom 需要 SVG 有固定像素尺寸
			if (!svgElement.getAttribute("viewBox")) {
				return;
			}

			// 读取 CSS 约束后的实际渲染尺寸
			const rect = svgElement.getBoundingClientRect();
			svgElement.setAttribute("width", `${rect.width}px`);
			svgElement.setAttribute("height", `${rect.height}px`);
			svgElement.style.maxWidth = "none";
			svgElement.style.height = "";

			try {
				const panZoomInstance = window.svgPanZoom(svgElement, {
					panEnabled: true,
					zoomEnabled: true,
					controlIconsEnabled: false,
					mouseWheelZoomEnabled: false,
					dblClickZoomEnabled: true,
					minZoom: 0.5,
					maxZoom: 5,
					fit: true,
					center: true,
					zoomScaleSensitivity: 0.3,
					customEventsHandler: panZoomCustomEvents,
				});

				container._panZoomInstance = panZoomInstance;
				container.setAttribute("data-panzoom-init", "true");
				panZoomContainers.add(container);

				// 创建控制栏
				const controlsDiv = document.createElement("div");
				controlsDiv.className = "mermaid-controls";

				const buttons = [
					{ label: "+", title: "放大", action: () => panZoomInstance.zoomIn() },
					{
						label: "\u2212",
						title: "缩小",
						action: () => panZoomInstance.zoomOut(),
					},
					{
						label: "\u21BA",
						title: "重置",
						action: () => {
							panZoomInstance.resetZoom();
							panZoomInstance.resetPan();
							panZoomInstance.center();
						},
					},
					{
						label: "\u26F6",
						title: "全屏",
						action: () => openFullscreen(container),
					},
				];

				buttons.forEach((btn) => {
					const button = document.createElement("button");
					button.className = "mermaid-ctrl-btn";
					button.textContent = btn.label;
					button.title = btn.title;
					button.addEventListener("click", (e) => {
						e.preventDefault();
						e.stopPropagation();
						btn.action();
					});
					controlsDiv.appendChild(button);
				});

				container.appendChild(controlsDiv);
			} catch (e) {
				console.warn("Failed to initialize svg-pan-zoom for a diagram:", e);
			}
		});
	}

	// 全屏查看
	function openFullscreen(container) {
		const svgElement = container.querySelector(".mermaid svg");
		if (!svgElement) return;

		// 创建 overlay
		const overlay = document.createElement("div");
		overlay.className = "mermaid-fullscreen-overlay";

		// 全屏内容区
		const content = document.createElement("div");
		content.className = "mermaid-fs-content";

		// 克隆 SVG
		const clonedSvg = svgElement.cloneNode(true);
		clonedSvg.style.filter = "";
		clonedSvg.setAttribute("width", "100%");
		clonedSvg.setAttribute("height", "100%");
		clonedSvg.style.maxWidth = "none";
		content.appendChild(clonedSvg);

		// 全屏控制栏
		const fsControls = document.createElement("div");
		fsControls.className = "mermaid-fs-controls";

		let fsInstance = null;

		const closeOverlay = () => {
			if (fsInstance) {
				try {
					fsInstance.destroy();
				} catch (_e) {
					// 忽略
				}
			}
			overlay.remove();
			document.removeEventListener("keydown", escHandler);
		};

		const escHandler = (e) => {
			if (e.key === "Escape") {
				closeOverlay();
			}
		};

		const fsButtons = [
			{
				label: "+",
				title: "放大",
				action: () => fsInstance?.zoomIn(),
			},
			{
				label: "\u2212",
				title: "缩小",
				action: () => fsInstance?.zoomOut(),
			},
			{
				label: "\u21BA",
				title: "重置",
				action: () => {
					if (fsInstance) {
						fsInstance.resetZoom();
						fsInstance.resetPan();
						fsInstance.center();
					}
				},
			},
			{ label: "\u2715", title: "关闭", action: closeOverlay },
		];

		fsButtons.forEach((btn) => {
			const button = document.createElement("button");
			button.className = "mermaid-ctrl-btn";
			button.textContent = btn.label;
			button.title = btn.title;
			button.addEventListener("click", (e) => {
				e.preventDefault();
				e.stopPropagation();
				btn.action();
			});
			fsControls.appendChild(button);
		});

		overlay.appendChild(content);
		overlay.appendChild(fsControls);
		document.body.appendChild(overlay);

		// 点击背景关闭
		overlay.addEventListener("click", (e) => {
			if (e.target === overlay) {
				closeOverlay();
			}
		});

		// ESC 关闭
		document.addEventListener("keydown", escHandler);

		// 在 overlay 中的 SVG 上初始化 pan-zoom
		requestAnimationFrame(() => {
			try {
				fsInstance = window.svgPanZoom(clonedSvg, {
					panEnabled: true,
					zoomEnabled: true,
					controlIconsEnabled: false,
					mouseWheelZoomEnabled: true,
					dblClickZoomEnabled: true,
					minZoom: 0.3,
					maxZoom: 10,
					fit: true,
					center: true,
					zoomScaleSensitivity: 0.3,
					customEventsHandler: panZoomCustomEvents,
				});
			} catch (e) {
				console.warn("Failed to initialize fullscreen pan-zoom:", e);
			}
		});
	}

	// 主初始化函数
	async function initialize() {
		try {
			// 设置监听器
			setupMutationObserver();
			setupEventListeners();

			// 初始化主题状态
			initializeThemeState();

			// 加载并初始化 Mermaid，同时加载 svg-pan-zoom
			await Promise.all([loadMermaid(), loadSvgPanZoom()]);
			await initializeMermaid();
		} catch (error) {
			console.error("Failed to initialize Mermaid system:", error);
		}
	}

	// 启动初始化
	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", initialize);
	} else {
		initialize();
	}
})();
