import I18nKey from "@i18n/i18nKey";
import { i18n } from "@i18n/translation";
import { getSortedPosts } from "@utils/content-utils";
import { isPubliclyListed } from "@utils/post-visibility";
import { url } from "@utils/url-utils";
import type { APIContext } from "astro";
import { siteConfig } from "@/config";

// llms.txt（https://llmstxt.org/）：写给大模型看的站点导航，移植自上游 Firefly #627。
// 最近文章属于聚合位置，只收可公开列出的文章；另外排除 seoNoIndex 的文章：
// 不想被搜索引擎收录的文章，也不该主动推给 AI 爬虫。
// 文件以 UTF-8 输出，Content-Type 见 public/_headers（上游用 BOM，这里改用响应头声明编码）。

const RECENT_POSTS_COUNT = 20;

type KeyPage = {
	labelKey: I18nKey;
	path: string;
	descKey?: I18nKey;
	pageKey?: keyof typeof siteConfig.pages;
};

// 首页、归档、关于始终列出；其余按 siteConfig.pages 的开关过滤
const KEY_PAGES: KeyPage[] = [
	{ labelKey: I18nKey.home, path: "/" },
	{ labelKey: I18nKey.archive, path: "/archive/" },
	{ labelKey: I18nKey.about, path: "/about/" },
	{
		labelKey: I18nKey.friends,
		path: "/friends/",
		descKey: I18nKey.friendsDescription,
		pageKey: "friends",
	},
	{
		labelKey: I18nKey.guestbook,
		path: "/guestbook/",
		descKey: I18nKey.guestbookDescription,
		pageKey: "guestbook",
	},
	{
		labelKey: I18nKey.projects,
		path: "/projects/",
		descKey: I18nKey.projectsSubtitle,
		pageKey: "projects",
	},
	{
		labelKey: I18nKey.skills,
		path: "/skills/",
		descKey: I18nKey.skillsSubtitle,
		pageKey: "skills",
	},
	{
		labelKey: I18nKey.timeline,
		path: "/timeline/",
		descKey: I18nKey.timelineSubtitle,
		pageKey: "timeline",
	},
	{
		labelKey: I18nKey.gallery,
		path: "/gallery/",
		descKey: I18nKey.galleryDescription,
		pageKey: "gallery",
	},
	{
		labelKey: I18nKey.bangumi,
		path: "/bangumi/",
		descKey: I18nKey.bangumiSubtitle,
		pageKey: "bangumi",
	},
	{
		labelKey: I18nKey.anime,
		path: "/anime/",
		descKey: I18nKey.animeSubtitle,
		pageKey: "anime",
	},
];

/** 折叠换行和多余空白，保证每条链接只占一行 Markdown 列表项 */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export async function GET(context: APIContext): Promise<Response> {
	const base = context.site ?? new URL(siteConfig.site_url);
	const abs = (path: string): string => new URL(url(path), base).href;

	const lines: string[] = [
		`# ${oneLine(siteConfig.title)}`,
		`> ${oneLine(siteConfig.description || siteConfig.subtitle || "")}`,
		"",
		"## Key Pages",
	];
	for (const page of KEY_PAGES) {
		if (page.pageKey && !siteConfig.pages[page.pageKey]) continue;
		const label = i18n(page.labelKey);
		const desc = page.descKey ? oneLine(i18n(page.descKey)) : "";
		const link = abs(page.path);
		lines.push(
			desc ? `- [${label}](${link}): ${desc}` : `- [${label}](${link})`,
		);
	}

	const recentPosts = (await getSortedPosts())
		.filter(
			(post) => isPubliclyListed(post.data) && post.data.seoNoIndex !== true,
		)
		.slice(0, RECENT_POSTS_COUNT);

	lines.push("", "## Recent Posts");
	for (const post of recentPosts) {
		const title = oneLine(post.data.title);
		const desc = oneLine(post.data.description || "");
		const link = abs(`/posts/${post.id}/`);
		lines.push(
			desc ? `- [${title}](${link}): ${desc}` : `- [${title}](${link})`,
		);
	}

	return new Response(`${lines.join("\n")}\n`, {
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
}
