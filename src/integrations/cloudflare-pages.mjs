/**
 * Cloudflare Pages 构建后处理（astro:build:done）：
 * 1. 给产物 HTML 的每个 <script> 加 data-cfasync="false"，让 Rocket Loader
 *    跳过本站脚本（原因见 ./rocket-loader.mjs）；
 * 2. 把按配置推导出的来源合并进 _headers 的 CSP（见 ./csp.mjs）。
 *
 * pnpm dev 不经过这里，dev 环境本来也不应用 _headers。
 */

import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCspSources } from "./csp.mjs";
import { addCfAsyncToScripts } from "./rocket-loader.mjs";

async function* walkHtmlFiles(dir) {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			yield* walkHtmlFiles(path);
		} else if (entry.isFile() && entry.name.endsWith(".html")) {
			yield path;
		}
	}
}

/**
 * @param {{ cspSources?: Record<string, string[]> }} [options]
 * @returns {import("astro").AstroIntegration}
 */
export function cloudflarePages({ cspSources = {} } = {}) {
	return {
		name: "firefly:cloudflare-pages",
		hooks: {
			"astro:build:done": async ({ dir, logger }) => {
				const outDir = fileURLToPath(dir);

				let pages = 0;
				let scripts = 0;
				for await (const file of walkHtmlFiles(outDir)) {
					const original = await readFile(file, "utf8");
					const { html, count } = addCfAsyncToScripts(original);
					if (count > 0) {
						await writeFile(file, html);
						pages++;
						scripts += count;
					}
				}
				logger.info(
					`Rocket Loader opt-out: ${scripts} scripts in ${pages} pages`,
				);

				const headersPath = join(outDir, "_headers");
				if (!existsSync(headersPath)) {
					logger.warn(`${headersPath} not found, CSP not patched`);
					return;
				}
				const { text, count } = applyCspSources(
					await readFile(headersPath, "utf8"),
					cspSources,
				);
				if (count === 0) {
					logger.warn("_headers has no Content-Security-Policy to patch");
					return;
				}
				await writeFile(headersPath, text);
				const added = Object.entries(cspSources)
					.map(([directive, values]) => `${directive} ${values.join(" ")}`)
					.join("; ");
				logger.info(`CSP sources from config: ${added || "(none)"}`);
			},
		},
	};
}
