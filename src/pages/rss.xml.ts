import rss, { type RSSFeedItem } from "@astrojs/rss";
import I18nKey from "@i18n/i18nKey";
import { i18n } from "@i18n/translation";
import { getSortedPosts } from "@utils/content-utils";
import { getFeedEntries } from "@utils/feed-utils";
import type { APIContext } from "astro";
import { siteConfig } from "@/config";
import pkg from "../../package.json";

export async function GET(context: APIContext): Promise<Response> {
	// 订阅源只输出公开内容：getFeedEntries 已过滤 private / unlisted、加密以及受限访问的文章，
	// 避免非公开内容通过 RSS 外泄。password 保护的文章仍保留条目，但正文换成提示文案。
	const feedItems: RSSFeedItem[] = getFeedEntries(await getSortedPosts()).map(
		(entry) => ({
			title: entry.title,
			pubDate: entry.published,
			description: entry.description,
			link: entry.link,
			content: entry.isPasswordProtected
				? i18n(I18nKey.passwordProtectedRss)
				: entry.description,
		}),
	);
	return rss({
		title: siteConfig.title,
		description: siteConfig.subtitle || "No description",
		site: context.site ?? "https://firefly.cuteleaf.cn",
		customData: `<templateTheme>Firefly</templateTheme>
		<templateThemeVersion>${pkg.version}</templateThemeVersion>
		<templateThemeUrl>https://github.com/CuteLeaf/Firefly</templateThemeUrl>
		<lastBuildDate>${new Date().toUTCString()}</lastBuildDate>`,
		items: feedItems,
	});
}
