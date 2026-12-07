import { getSortedPosts } from "@utils/content-utils";
import { buildAtomFeed, getFeedEntries } from "@utils/feed-utils";
import type { APIContext } from "astro";
import { profileConfig, siteConfig } from "@/config";
import pkg from "../../package.json";

// Atom 订阅（移植自上游 #627）。与 RSS 一样只输出摘要、只收可公开列出的文章，见 feed-utils.ts
export async function GET(context: APIContext): Promise<Response> {
	const entries = getFeedEntries(await getSortedPosts());
	const xml = buildAtomFeed({
		site: context.site ?? new URL(siteConfig.site_url),
		title: siteConfig.title,
		subtitle: siteConfig.subtitle || siteConfig.description || "",
		entries,
		authorName: profileConfig.name,
		generator: `Firefly v${pkg.version}`,
	});
	return new Response(xml, {
		headers: { "Content-Type": "application/atom+xml; charset=utf-8" },
	});
}
