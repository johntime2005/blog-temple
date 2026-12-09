import type { APIContext } from "astro";
import { siteConfig } from "@/config";
import { buildCmsConfig, listPostSubdirs } from "@/utils/cms-config";

// 必须预渲染为静态文件：本站是纯静态部署（functions 模式），
// prerender=false 的路由不会部署，CMS 将拿不到配置文件（404）。
// 目录列表由 import.meta.glob 在构建期解析，静态化没有信息损失。
export const prerender = true;

const postModules = import.meta.glob("/src/content/posts/**/*.{md,mdx}", {
	eager: false,
});

// 配置的内容在 src/utils/cms-config.ts（tests/content-contract.test.mjs 也从那里生成同一份配置）
export async function GET(_context: APIContext): Promise<Response> {
	const config = buildCmsConfig({
		// 预渲染时请求 origin 不可靠，使用站点配置的正式域名
		origin: siteConfig.site_url.replace(/\/$/, ""),
		subdirs: listPostSubdirs(Object.keys(postModules)),
	});
	return new Response(config, {
		headers: {
			"Content-Type": "text/yaml; charset=utf-8",
		},
	});
}
