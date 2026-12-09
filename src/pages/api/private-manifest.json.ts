/**
 * 私密文章清单（构建期静态生成，AES 加密后输出）
 *
 * 产物：/api/private-manifest.json → { "data": "<AES 密文>" }
 *
 * Pages Functions 读不到 Astro 内容集合，所以私密文章列表在构建期生成；
 * 但明文清单会泄漏私密文章的标题/描述，因此用与文章正文相同的
 * 密钥派生方式加密：hmacSha256(主密钥, "system:private-manifest")。
 *
 * 客户端（PrivatePostList.svelte）流程：
 *   POST /api/auth/key { token, slug: "system:private-manifest" }（仅站长放行）
 *   → fetch 本文件 → decryptContent(data, key) → JSON.parse
 *
 * 构建时读不到主密钥则输出 { data: null }（与文章加密的行为一致：
 * 宁可不输出，也不用弱密钥加密）。
 */

import { getPostSettingSources, getPosts } from "@/utils/post-collection";
import { isPostBuilt, isPubliclyListed } from "@/utils/post-visibility";
import { encryptContent, hmacSha256 } from "@/utils/security";
import { removeFileExtension } from "@/utils/url-utils";

export const prerender = true;

// 与 PrivatePostList.svelte 中的取键 slug 保持一致
const MANIFEST_SLUG = "system:private-manifest";

export async function GET(): Promise<Response> {
	// 可见性、加密等已按分类算好：继承了私密分类的文章也在这份清单里
	const allPosts = await getPosts(({ data }) =>
		isPostBuilt(data, import.meta.env.PROD),
	);

	// 站长可见的私密集合：生成了页面、但不能公开列出的文章
	// （private / unlisted / 加密 / 非公开访问级别；草稿在生产环境不生成页面，不在此列）。
	// /admin/ 静态页只带公开文章，其余文章由后台登录后解密本清单补全。
	const privatePosts = allPosts
		.filter(({ data }) => !isPubliclyListed(data))
		.sort((a, b) => b.data.published.getTime() - a.data.published.getTime())
		.map((post) => ({
			id: post.id,
			slug: removeFileExtension(post.id),
			// 后台 API 用文件路径定位文章（entry.id 可能经过 slug 化，与文件名不同）
			filePath: post.filePath ?? "",
			data: {
				title: post.data.title,
				published: post.data.published.toISOString(),
				description: post.data.description || "",
				tags: post.data.tags || [],
				category: post.data.category || "",
				visibility: post.data.visibility,
				accessLevel: post.data.accessLevel,
				encrypted: !!post.data.encrypted,
				encryptionId: post.data.encryptionId || "",
				// 每项设置来自文章自己、分类还是全站默认，后台据此区分「继承的」和「单独设置的」
				settingSources: getPostSettingSources(post.data),
			},
		}));

	const secret =
		import.meta.env.SITE_SECRET || import.meta.env.GITHUB_CLIENT_SECRET || "";

	if (!secret) {
		console.warn(
			"[private-manifest] 构建时读不到加密主密钥，私密文章清单不输出。",
		);
		return new Response(JSON.stringify({ data: null }), {
			headers: { "Content-Type": "application/json" },
		});
	}

	const key = await hmacSha256(secret, MANIFEST_SLUG);
	const ciphertext = encryptContent(JSON.stringify(privatePosts), key);

	return new Response(JSON.stringify({ data: ciphertext }), {
		headers: { "Content-Type": "application/json" },
	});
}
