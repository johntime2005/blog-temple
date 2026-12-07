import type { CollectionEntry } from "astro:content";
import { isPubliclyListed } from "@utils/post-visibility";
import { url } from "@utils/url-utils";

/**
 * 订阅源（RSS / Atom）共用的工具。移植自上游 Firefly #627，按本仓库的约束做了两处调整：
 *
 * 1. 只输出摘要（description），不渲染正文。上游用 AstroContainer 渲染全文，
 *    本仓库在 f87b1e48（fix: stabilize cloudflare build outputs）里因为 Cloudflare
 *    构建不稳定去掉了全文渲染，这里保持一致，也就不引入 astro:container 等依赖。
 * 2. 只收可公开列出的文章（isPubliclyListed）：订阅源是聚合位置，
 *    getSortedPosts() 返回的列表里含有 private / unlisted / 加密文章，必须先过滤。
 */

/** 归一化后的订阅条目，RSS 与 Atom 共用 */
export type FeedEntry = {
	post: CollectionEntry<"posts">;
	title: string;
	/** BASE_URL 感知的相对路径，如 "/posts/foo/" */
	link: string;
	published: Date;
	updated: Date;
	/** 已剥离 XML 非法字符的描述 */
	description: string;
	/** frontmatter 里设置了 password（文章仍公开列出，正文需输入密码） */
	isPasswordProtected: boolean;
};

/** 移除 XML 非法字符（W3C 字符集之外），避免订阅文件解析失败 */
export function stripInvalidXmlChars(str: string): string {
	return str.replace(
		// biome-ignore lint/suspicious/noControlCharactersInRegex: https://www.w3.org/TR/xml/#charsets
		/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F﷐-﷯￾￿]/g,
		"",
	);
}

/** XML 文本转义：先剥离非法字符，再转义 5 个 XML 特殊字符 */
export function escapeXml(str: string): string {
	return stripInvalidXmlChars(str)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/** 订阅条目：过滤掉不能公开列出的文章，保持传入的顺序 */
export function getFeedEntries(
	posts: readonly CollectionEntry<"posts">[],
): FeedEntry[] {
	return posts
		.filter((post) => isPubliclyListed(post.data))
		.map((post) => ({
			post,
			title: post.data.title,
			link: url(`/posts/${post.id}/`),
			published: post.data.published,
			updated: post.data.updated ?? post.data.published,
			description: stripInvalidXmlChars(post.data.description || ""),
			isPasswordProtected: Boolean(post.data.password),
		}));
}

/** 构建 Atom 1.0（RFC 4287）订阅；只输出摘要，Atom 要求 id 与链接为绝对 IRI */
export function buildAtomFeed(opts: {
	site: URL;
	title: string;
	subtitle: string;
	entries: FeedEntry[];
	authorName: string;
	generator: string;
}): string {
	const { site, title, subtitle, entries, authorName, generator } = opts;
	const absolute = (path: string): string => new URL(path, site).href;
	const siteRoot = absolute(url("/"));
	const selfLink = absolute(url("/atom.xml"));
	const feedUpdated =
		entries.reduce<Date | null>(
			(latest, e) =>
				latest === null || e.updated > latest ? e.updated : latest,
			null,
		) ?? new Date();

	const entryXml = entries
		.map((e) => {
			const entryUrl = absolute(e.link);
			const entryAuthor = e.post.data.author?.trim() || authorName;
			return `  <entry>
    <id>${escapeXml(entryUrl)}</id>
    <title type="text">${escapeXml(e.title)}</title>
    <published>${e.published.toISOString()}</published>
    <updated>${e.updated.toISOString()}</updated>
    <author><name>${escapeXml(entryAuthor)}</name></author>
    <link rel="alternate" href="${escapeXml(entryUrl)}"/>
    <summary type="text">${escapeXml(e.description)}</summary>
  </entry>`;
		})
		.join("\n");

	return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${escapeXml(siteRoot)}</id>
  <title type="text">${escapeXml(title)}</title>
  <subtitle type="text">${escapeXml(subtitle)}</subtitle>
  <updated>${feedUpdated.toISOString()}</updated>
  <author><name>${escapeXml(authorName)}</name></author>
  <link rel="alternate" href="${escapeXml(siteRoot)}"/>
  <link rel="self" href="${escapeXml(selfLink)}"/>
  <generator uri="https://github.com/CuteLeaf/Firefly">${escapeXml(generator)}</generator>
${entryXml}
</feed>
`;
}
