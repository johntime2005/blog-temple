import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import cloudflare from "@astrojs/cloudflare";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import svelte from "@astrojs/svelte";
import { pluginCollapsibleSections } from "@expressive-code/plugin-collapsible-sections";
import { pluginLineNumbers } from "@expressive-code/plugin-line-numbers";
import swup from "@swup/astro";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import expressiveCode from "astro-expressive-code";
import icon from "astro-icon";
import katex from "katex";
import rehypeAutolinkHeadings from "rehype-autolink-headings";
import rehypeComponents from "rehype-components"; /* Render the custom directive content */
import rehypeKatex from "rehype-katex";
import "katex/dist/contrib/mhchem.mjs"; // 加载 mhchem 扩展
import { pluginCollapsible } from "expressive-code-collapsible"; /* Collapsible */
import { pluginLanguageBadge } from "expressive-code-language-badge"; /* Language Badge */
import rehypeCallouts from "rehype-callouts";
import rehypeSlug from "rehype-slug";
import remarkDirective from "remark-directive"; /* Handle directives */
import remarkMath from "remark-math";
import remarkSectionize from "remark-sectionize";
import {
	commentConfig,
	expressiveCodeConfig,
	musicPlayerConfig,
	plantumlConfig,
	siteConfig,
} from "./src/config";
import I18nKey from "./src/i18n/i18nKey";
import { cloudflarePages } from "./src/integrations/cloudflare-pages.mjs";
import { postAccessGuard } from "./src/integrations/post-access-guard.mjs";
import { collectCspSources } from "./src/integrations/csp.mjs";
import { i18n } from "./src/i18n/translation";
import { GithubCardComponent } from "./src/plugins/rehype-component-github-card.mjs";
import rehypeEmailProtection from "./src/plugins/rehype-email-protection.mjs";
import rehypeExternalLinks from "./src/plugins/rehype-external-links.mjs";
import rehypeFigure from "./src/plugins/rehype-figure.mjs";
import { rehypeMermaid } from "./src/plugins/rehype-mermaid.mjs";
import { rehypePlantuml } from "./src/plugins/rehype-plantuml.mjs";
import { parseDirectiveNode } from "./src/plugins/remark-directive-rehype.js";
import { remarkExcerpt } from "./src/plugins/remark-excerpt.js";
import { remarkImageGrid } from "./src/plugins/remark-image-grid.js";
import { remarkObsidianImage } from "./src/plugins/remark-obsidian-image.js";
import { remarkMermaid } from "./src/plugins/remark-mermaid.js";
import { remarkPlantuml } from "./src/plugins/remark-plantuml.js";
import { remarkReadingTime } from "./src/plugins/remark-reading-time.mjs";

if (process.env.NODE_ENV === "development") {
	setMaxListeners(20);
}

// Workers 专用的 Wrangler 配置。
// 必须显式指定：仓库根目录的 wrangler.toml 是 Cloudflare Pages 配置
// （含 pages_build_output_dir），适配器若读到它会因 ASSETS 为 Pages 保留名而构建失败。
const cloudflareConfigPath = "./.cloudflare/wrangler.jsonc";

// Pages 部署（默认分支）不挂适配器：本站纯静态输出，运行时逻辑全在 functions/，
// 适配器的 server 产物历来被 flatten-pages-output.js 丢弃，它实际只贡献图片服务，
// 而该服务两种配置都会弄崩 CI 构建：
//  - 默认 workerd 预渲染在 Pages 构建容器里禁止动态 WebAssembly 编译，
//    报 "Wasm code generation disallowed by embedder" 后中断；
//  - compile + node 预渲染则把原图发射到 dist/client/_astro/，generate 阶段
//    却从 dist/_astro/ 读取，无残留产物的干净环境（CI）必然 ENOENT 失败。
// 无适配器时用 Astro 内置 sharp 服务在构建时生成静态优化图片，产物直接在 dist/。
const adapter = process.env.CF_WORKERS
	? cloudflare({
			prerenderEnvironment: "node",
			imageService: "passthrough",
			configPath: cloudflareConfigPath,
		})
	: undefined;

// sitemap 不收录带 noindex 的页面：unlisted、加密、受限访问的文章（判定见
// src/utils/post-visibility.ts），以及 seoNoIndex 文章和其他 noindex 页面。
// 插件只把 URL 交给 filter，所以直接读构建产物里的 <meta name="robots">，
// 「哪些页面 noindex」就只在页面里实现一次。sitemap 在 astro:build:done 阶段生成，
// 此时页面已写入 dist/（无适配器）或 dist/client/（CF_WORKERS 模式）。
const buildOutputDirs = [
	fileURLToPath(new URL("./dist/", import.meta.url)),
	fileURLToPath(new URL("./dist/client/", import.meta.url)),
];

function isNoIndexPage(pageUrl) {
	const pathname = decodeURIComponent(new URL(pageUrl).pathname);
	for (const dir of buildOutputDirs) {
		const file = join(dir, pathname, "index.html");
		if (!existsSync(file)) continue;
		const html = readFileSync(file, "utf8");
		const headEnd = html.indexOf("</head>");
		const head = headEnd === -1 ? html : html.slice(0, headEnd);
		return (head.match(/<meta\b[^>]*>/gi) ?? []).some(
			(tag) =>
				/\bname=["']?robots["']?[\s/>]/i.test(tag) &&
				/\bcontent=["'][^"']*\bnoindex\b/i.test(tag),
		);
	}
	return false;
}

// rehype-mermaid、rehype-plantuml 把各自的渲染脚本（?raw 导入）原样注入每篇带图表的文章。
// Astro 的内容缓存（node_modules/.astro）只在 Astro 配置、内容集合配置或 Astro 版本变化时才清空，
// 其中 Astro 配置按 JSON 序列化比较，插件函数不参与，所以只改脚本时，已缓存的文章仍带着旧脚本。
// 把脚本内容的哈希作为插件参数，脚本一改缓存就失效
function fileHash(path) {
	return createHash("sha256")
		.update(readFileSync(fileURLToPath(new URL(path, import.meta.url))))
		.digest("hex")
		.slice(0, 16);
}

// https://astro.build/config
export default defineConfig({
	output: "static",
	site: siteConfig.site_url,

	base: "/",
	trailingSlash: "ignore",

	adapter,
	// 图像优化配置
	image: {
		// 全局响应式布局
		layout: "constrained",
	},

	// Astro 7 起 compressHTML 默认改为 "jsx"（按 JSX 规则剥掉行内元素间空白），
	// 这会改变主题大量行内元素的渲染间距；显式保持 v6 的 HTML 感知压缩行为。
	compressHTML: true,

	// 并行渲染页面：128 页实测把渲染段从 ~33s 压到 ~27s（本站页面渲染
	// 含 KaTeX/加密等 CPU 任务，收益有限但稳定）。过高会增大内存峰值。
	build: {
		concurrency: 4,
	},

	// Astro 7 已移除 rustCompiler / queuedRendering 实验标志：
	// Rust 编译器成为唯一编译器，队列渲染成为默认行为。
	integrations: [
		// 必须在最前：构建开始时检查没有代码绕过 getPosts() 读取文章（见 post-access-guard.mjs）
		postAccessGuard(),
		swup({
			theme: false,
			animationClass: "transition-swup-", // see https://swup.js.org/options/#animationselector
			// the default value `transition-` cause transition delay
			// when the Tailwind class `transition-all` is used
			containers: [
				"#banner-overlay-container",
				"#banner-dim-container",
				"#swup-container",
				"#left-sidebar-dynamic",
				"#right-sidebar-dynamic",
				"#floating-toc-wrapper",
			],
			smoothScrolling: false,
			cache: true,
			preload: true,
			accessibility: true,
			updateHead: true,
			updateBodyClass: false,
			globalInstance: true,
			// @swup/astro 只认上面这些它自己的选项，再转成 Swup 的配置和插件。resolveUrl、
			// skipPopStateHandling、animateHistoryBrowsing 这类 Swup 原生选项写在这里会被直接丢掉，不起作用
		}),

		icon({
			include: {
				"material-symbols": ["*"],
				"fa6-brands": ["*"],
				"fa6-regular": ["*"],
				"fa6-solid": ["*"],
				"fa7-brands": ["*"],
				"fa7-regular": ["*"],
				"fa7-solid": ["*"],
				"simple-icons": ["*"],
				mdi: ["*"],
				mingcute: ["*"],
			},
		}),
		expressiveCode({
			themes: [expressiveCodeConfig.darkTheme, expressiveCodeConfig.lightTheme],
			useDarkModeMediaQuery: false,
			themeCssSelector: (theme) => `[data-theme='${theme.name}']`,
			plugins: [
				// pluginLanguageBadge 配置 - 从expressiveCodeConfig读取设置
				...(expressiveCodeConfig.pluginLanguageBadge?.enable === true
					? [pluginLanguageBadge()]
					: []),
				pluginCollapsibleSections(),
				pluginLineNumbers(),
				// pluginCollapsible 配置 - 从expressiveCodeConfig读取设置，使用i18n文本
				...(expressiveCodeConfig.pluginCollapsible?.enable === true
					? [
							pluginCollapsible({
								lineThreshold:
									expressiveCodeConfig.pluginCollapsible.lineThreshold || 15,
								previewLines:
									expressiveCodeConfig.pluginCollapsible.previewLines || 8,
								defaultCollapsed:
									expressiveCodeConfig.pluginCollapsible.defaultCollapsed ??
									true,
								expandButtonText: i18n(I18nKey.codeCollapsibleShowMore),
								collapseButtonText: i18n(I18nKey.codeCollapsibleShowLess),
								expandedAnnouncement: i18n(I18nKey.codeCollapsibleExpanded),
								collapsedAnnouncement: i18n(I18nKey.codeCollapsibleCollapsed),
							}),
						]
					: []),
			],
			defaultProps: {
				wrap: false,
				overridesByLang: {
					shellsession: {
						showLineNumbers: false,
					},
				},
			},
			styleOverrides: {
				borderRadius: "0.75rem",
				codeFontSize: "0.875rem",
				codeFontFamily:
					"'JetBrains Mono Variable', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
				codeLineHeight: "1.5rem",
				frames: {},
				textMarkers: {
					delHue: 0,
					insHue: 180,
					markHue: 250,
				},
				languageBadge: {
					fontSize: "0.75rem",
					fontWeight: "bold",
					borderRadius: "0.25rem",
					opacity: "1",
					borderWidth: "0px",
					borderColor: "transparent",
				},
			},
			frames: {
				showCopyToClipboardButton: true,
			},
		}),
		svelte(),
		sitemap({
			filter: (page) => {
				if (isNoIndexPage(page)) {
					return false;
				}

				// 根据页面开关配置过滤sitemap
				const url = new URL(page);
				const pathname = url.pathname;

				if (pathname === "/friends/" && !siteConfig.pages.friends) {
					return false;
				}
				if (pathname === "/sponsor/" && !siteConfig.pages.sponsor) {
					return false;
				}
				if (pathname === "/guestbook/" && !siteConfig.pages.guestbook) {
					return false;
				}
				if (pathname === "/bangumi/" && !siteConfig.pages.bangumi) {
					return false;
				}
				if (pathname.startsWith("/gallery/") && !siteConfig.pages.gallery) {
					return false;
				}

				return true;
			},
		}),
		mdx(),
		// 构建后处理：让 Rocket Loader 跳过本站脚本、按配置补全 _headers 的 CSP
		cloudflarePages({
			cspSources: collectCspSources({
				siteConfig,
				commentConfig,
				musicPlayerConfig,
			}),
		}),
	],
	markdown: {
		remarkPlugins: [
			remarkMath,
			remarkObsidianImage,
			remarkReadingTime,
			remarkImageGrid,
			remarkExcerpt,
			remarkDirective,
			remarkSectionize,
			parseDirectiveNode,
			remarkMermaid,
			[remarkPlantuml, plantumlConfig],
		],
		rehypePlugins: [
			[rehypeKatex, { katex }],
			[rehypeCallouts, { theme: siteConfig.rehypeCallouts.theme }],
			rehypeSlug,
			[
				rehypeMermaid,
				{
					renderScriptHash: fileHash("./src/plugins/mermaid-render-script.js"),
				},
			],
			[
				rehypePlantuml,
				{
					renderScriptHash: fileHash("./src/plugins/plantuml-render-script.js"),
				},
			],
			rehypeFigure,
			[rehypeExternalLinks, { siteUrl: siteConfig.site_url }],
			[rehypeEmailProtection, { method: "base64" }], // 邮箱保护插件，支持 'base64' 或 'rot13'
			[
				rehypeComponents,
				{
					components: {
						github: GithubCardComponent,
					},
				},
			],
			[
				rehypeAutolinkHeadings,
				{
					behavior: "append",
					properties: {
						className: ["anchor"],
					},
					content: {
						type: "element",
						tagName: "span",
						properties: {
							className: ["anchor-icon"],
							"data-pagefind-ignore": true,
						},
						children: [
							{
								type: "text",
								value: "#",
							},
						],
					},
				},
			],
		],
	},
	vite: {
		define: {},
		plugins: [tailwindcss()],
		ssr: {
			external: ["sharp", "satori", "@resvg/resvg-js"],
		},
		server: {
			watch: {
				ignored: ["**/package/**", "**/Firefly-docs/**"],
			},
		},
		resolve: {
			alias: {
				"@rehype-callouts-theme": `rehype-callouts/theme/${siteConfig.rehypeCallouts.theme}`,
			},
		},
		build: {
			minify: "esbuild",
			esbuildOptions: {
				minify: true,
				// 删除 debugger 语句；console.log / console.debug 无副作用，未使用返回值时会被 dead code elimination 移除，
				// console.warn / console.error 保留，确保生产环境出错时仍有日志可查
				drop: ["debugger"],
				pure: ["console.log", "console.debug"],
			},
			rollupOptions: {
				onwarn(warning, warn) {
					// temporarily suppress this warning
					if (
						warning.message.includes("is dynamically imported by") &&
						warning.message.includes("but also statically imported by")
					) {
						return;
					}
					warn(warning);
				},
			},
			// CSS 优化
			cssCodeSplit: true,
			cssMinify: "esbuild",
			assetsInlineLimit: 4096,
		},
	},
});

