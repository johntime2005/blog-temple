/**
 * 一次提交多个文件（GitHub Git Data API）
 *
 * 后台改文章设置、批量改文章、调整分类顺序时使用：不论改几个文件都只产生一个 commit，
 * Pages 只重新构建一次。逐个用 Contents API 写会产生 N 个 commit，每个都触发一次构建。
 *
 * 并发安全：先读分支当前的 commit（getBranchHead），文件内容也按这个 commit 读取（readFileAt），
 * 最后更新分支时不强制推送。如果这期间分支上有了别的提交，GitHub 返回 422，
 * 这里转成 GitHubConflictError，不会覆盖别人刚做的修改，调用方提示用户重试即可。
 *
 * 子请求数：读分支 2 个 + 每个文件读 1 个 + 建 tree、建 commit、更新分支 3 个，共 N + 5 个。
 * Workers 免费计划每次调用最多 50 个子请求，所以一次最多处理 MAX_FILES_PER_COMMIT 个文件。
 */

import type { GitHubConfig } from "./github";

const GITHUB_API = "https://api.github.com";
const API_VERSION = "2022-11-28";

/** 一次提交最多读写的文件数（见文件头的子请求预算，留出读分类文件等的余量） */
export const MAX_FILES_PER_COMMIT = 30;

export class GitHubConflictError extends Error {
	override name = "GitHubConflictError";
}

export interface BranchHead {
	commitSha: string;
	treeSha: string;
}

export interface FileChange {
	path: string;
	/** 新内容；null 表示删除该文件 */
	content: string | null;
}

function headers(token: string, accept = "application/vnd.github+json") {
	return {
		Authorization: `Bearer ${token}`,
		Accept: accept,
		"X-GitHub-Api-Version": API_VERSION,
		"Content-Type": "application/json",
		"User-Agent": "Blog-Admin-Bot/1.0",
	};
}

/** 路径逐段编码：中文、空格、# 等字符都能正确放进 URL */
export function encodeRepoPath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

function repoUrl(config: GitHubConfig, suffix: string): string {
	return `${GITHUB_API}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}${suffix}`;
}

async function failure(res: Response, what: string): Promise<Error> {
	const text = (await res.text()).slice(0, 300);
	return new Error(`GitHub ${what} 失败（${res.status}）：${text}`);
}

/** 分支当前指向的 commit 和它的根 tree */
export async function getBranchHead(config: GitHubConfig): Promise<BranchHead> {
	const refRes = await fetch(
		repoUrl(config, `/git/ref/heads/${encodeRepoPath(config.branch)}`),
		{ headers: headers(config.token) },
	);
	if (!refRes.ok) throw await failure(refRes, "读取分支");
	const ref = (await refRes.json()) as { object: { sha: string } };

	const commitRes = await fetch(
		repoUrl(config, `/git/commits/${ref.object.sha}`),
		{ headers: headers(config.token) },
	);
	if (!commitRes.ok) throw await failure(commitRes, "读取提交");
	const commit = (await commitRes.json()) as { tree: { sha: string } };

	return { commitSha: ref.object.sha, treeSha: commit.tree.sha };
}

/** 读取某个 commit 上的文件原文（UTF-8）；文件不存在返回 null */
export async function readFileAt(
	config: GitHubConfig,
	path: string,
	commitSha: string,
): Promise<string | null> {
	const res = await fetch(
		repoUrl(
			config,
			`/contents/${encodeRepoPath(path)}?ref=${encodeURIComponent(commitSha)}`,
		),
		{ headers: headers(config.token, "application/vnd.github.raw+json") },
	);
	if (res.status === 404) return null;
	if (!res.ok) throw await failure(res, `读取 ${path}`);
	return await res.text();
}

/** 列出某个 commit 上一个目录里的条目；目录不存在返回空数组 */
export async function listDirectoryAt(
	config: GitHubConfig,
	path: string,
	commitSha: string,
): Promise<Array<{ name: string; path: string; type: string }>> {
	const res = await fetch(
		repoUrl(
			config,
			`/contents/${encodeRepoPath(path)}?ref=${encodeURIComponent(commitSha)}`,
		),
		{ headers: headers(config.token) },
	);
	if (res.status === 404) return [];
	if (!res.ok) throw await failure(res, `列出 ${path}`);
	const data = (await res.json()) as unknown;
	return Array.isArray(data)
		? (data as Array<{ name: string; path: string; type: string }>)
		: [];
}

/**
 * 在 head 之上提交一组文件改动，并把分支快进到新 commit。
 * 分支已经不在 head（期间有别的提交）时抛出 GitHubConflictError。
 */
export async function commitFiles(
	config: GitHubConfig,
	head: BranchHead,
	changes: FileChange[],
	message: string,
): Promise<{ commitSha: string }> {
	if (changes.length === 0) throw new Error("没有要提交的改动");

	const treeRes = await fetch(repoUrl(config, "/git/trees"), {
		method: "POST",
		headers: headers(config.token),
		body: JSON.stringify({
			base_tree: head.treeSha,
			tree: changes.map((change) =>
				change.content === null
					? { path: change.path, mode: "100644", type: "blob", sha: null }
					: {
							path: change.path,
							mode: "100644",
							type: "blob",
							content: change.content,
						},
			),
		}),
	});
	if (!treeRes.ok) throw await failure(treeRes, "创建 tree");
	const tree = (await treeRes.json()) as { sha: string };

	const commitRes = await fetch(repoUrl(config, "/git/commits"), {
		method: "POST",
		headers: headers(config.token),
		body: JSON.stringify({
			message,
			tree: tree.sha,
			parents: [head.commitSha],
			committer: { name: "Blog Admin Bot", email: "admin@blog.local" },
		}),
	});
	if (!commitRes.ok) throw await failure(commitRes, "创建提交");
	const commit = (await commitRes.json()) as { sha: string };

	const refRes = await fetch(
		repoUrl(config, `/git/refs/heads/${encodeRepoPath(config.branch)}`),
		{
			method: "PATCH",
			headers: headers(config.token),
			body: JSON.stringify({ sha: commit.sha, force: false }),
		},
	);
	if (!refRes.ok) {
		const text = await refRes.text();
		// 只有「不是快进」才是并发冲突；分支保护、规则集等拒绝也是 422，要把 GitHub 的原因透传出去
		if (refRes.status === 409 || /not a fast[- ]forward/i.test(text)) {
			throw new GitHubConflictError(
				"仓库在这期间有了新的提交，为避免覆盖别人的修改，本次没有写入，请刷新后重试",
			);
		}
		throw new Error(`GitHub 更新分支失败（${refRes.status}）：${text.slice(0, 300)}`);
	}

	return { commitSha: commit.sha };
}
