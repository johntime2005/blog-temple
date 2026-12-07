#!/usr/bin/env node

/**
 * 文章备份到 Cloudflare Workers KV
 *
 * 每篇文章存成一个键（前缀 + 相对路径），值是 markdown 原文；
 * 索引键（前缀 + "index"）记录全部文章的路径、大小和 sha256。
 *
 * 每次运行先读索引，只写入新增或内容有变化的文章，全都没变时不写 KV。
 * Workers 免费版每天只有 1000 次 KV 写入，网站运行时（登录 session 等）也会写 KV。
 * 加 --force 参数会全部重写：pnpm backup-posts --force
 * 从仓库删除的文章只会从索引里去掉，KV 里的旧内容保留。
 *
 * 使用前需要设置环境变量：
 * - CLOUDFLARE_ACCOUNT_ID: Cloudflare 账户 ID
 * - CLOUDFLARE_API_TOKEN: Cloudflare API Token（需要 Workers KV Storage 的编辑权限）
 * - CLOUDFLARE_BACKUP_KV_NAMESPACE_ID: KV 命名空间 ID
 * - CLOUDFLARE_BACKUP_PREFIX: KV key 前缀(可选，默认 "posts:")
 *
 * 或在项目根目录创建 .env.backup 文件
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { glob } from "glob";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 尝试加载 .env.backup 文件
try {
	const envPath = join(__dirname, "../.env.backup");
	const envFile = readFileSync(envPath, "utf-8");
	for (const line of envFile.split("\n")) {
		const [key, value] = line.split("=");
		if (key && value) {
			process.env[key.trim()] = value.trim().replace(/^["']|["']$/g, "");
		}
	}
} catch (_error) {
	// 忽略错误，_error可能已通过其他方式设置
}

const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const KV_NAMESPACE_ID = process.env.CLOUDFLARE_BACKUP_KV_NAMESPACE_ID;
const KEY_PREFIX = (process.env.CLOUDFLARE_BACKUP_PREFIX || "posts:").trim();
const FORCE = process.argv.includes("--force");

if (!ACCOUNT_ID || !API_TOKEN || !KV_NAMESPACE_ID) {
	console.error("❌ 错误：缺少必要的环境变量");
	console.error("\n请设置以下环境变量或创建 .env.backup 文件：");
	console.error("  - CLOUDFLARE_ACCOUNT_ID");
	console.error("  - CLOUDFLARE_API_TOKEN");
	console.error("  - CLOUDFLARE_BACKUP_KV_NAMESPACE_ID");
	console.error("\n示例 .env.backup 文件：");
	console.error("CLOUDFLARE_ACCOUNT_ID=your-account-id");
	console.error("CLOUDFLARE_API_TOKEN=your-api-token");
	console.error("CLOUDFLARE_BACKUP_KV_NAMESPACE_ID=your-namespace-id");
	console.error("CLOUDFLARE_BACKUP_PREFIX=posts:");
	process.exit(1);
}

const KV_API_BASE = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/storage/kv/namespaces/${KV_NAMESPACE_ID}`;

/**
 * 调用返回 JSON 信封（success、errors、result）的 KV 接口
 */
async function kvRequest(method, path, body) {
	const response = await fetch(`${KV_API_BASE}${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${API_TOKEN}`,
			"Content-Type": "application/json",
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await response.text();

	let data;
	try {
		data = JSON.parse(text);
	} catch (_error) {
		throw new Error(
			`Cloudflare API 返回的不是 JSON (HTTP ${response.status}): ${text.slice(0, 200)}`,
		);
	}

	if (!data.success) {
		const detail = (data.errors ?? [])
			.map((error) => `${error.code}: ${error.message}`)
			.join("; ");
		throw new Error(
			`Cloudflare API 请求失败 (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
		);
	}

	return data.result;
}

/**
 * 读取一个键的原始值，键不存在时返回 null
 */
async function getValueText(key) {
	const response = await fetch(
		`${KV_API_BASE}/values/${encodeURIComponent(key)}`,
		{ headers: { Authorization: `Bearer ${API_TOKEN}` } },
	);

	if (response.status === 404) {
		return null;
	}

	const text = await response.text();
	if (!response.ok) {
		throw new Error(
			`读取 ${key} 失败 (HTTP ${response.status}): ${text.slice(0, 200)}`,
		);
	}

	return text;
}

/**
 * 批量写入，每个键算一次写入。
 * 单键写入接口只接受原始字节或 multipart/form-data，用 JSON 带 metadata 写入只能走批量接口。
 */
async function bulkPut(items) {
	const result = await kvRequest("PUT", "/bulk", items);
	const failed = result?.unsuccessful_keys ?? [];
	if (failed.length > 0) {
		throw new Error(`${failed.length} 个键写入失败: ${failed.join(", ")}`);
	}
}

/**
 * 读取上次备份的索引，返回 key → 条目（只收带 sha256 的条目）。
 * 没有可用的索引时附带 reason，调用方据此全部重写。
 */
async function loadPreviousIndex(indexKey) {
	const text = await getValueText(indexKey);
	if (text === null) {
		return { files: new Map(), reason: "KV 里还没有索引" };
	}

	let data;
	try {
		data = JSON.parse(text);
	} catch (_error) {
		return { files: new Map(), reason: "索引不是合法的 JSON" };
	}

	if (!Array.isArray(data?.files)) {
		// 旧版脚本把 {value, metadata} 当 JSON 请求体发给单键写入接口，
		// 如果 KV 原样存下了整个请求体，读回来就是这种包装格式
		const reason =
			typeof data?.value === "string"
				? "索引是旧版脚本写入的 {value, metadata} 包装格式"
				: "索引里没有文件列表";
		return { files: new Map(), reason };
	}

	const files = new Map();
	for (const entry of data.files) {
		if (typeof entry?.key === "string" && typeof entry.sha256 === "string") {
			files.set(entry.key, entry);
		}
	}

	return {
		files,
		reason: files.size === 0 ? "索引里没有内容哈希（旧版索引）" : null,
	};
}

/**
 * 备份文章
 */
async function backupPosts() {
	const postsDir = join(__dirname, "../src/content/posts");
	const files = await glob("**/*.md", { cwd: postsDir, nodir: true });

	if (files.length === 0) {
		console.log("⚠️ 未找到需要备份的文章");
		return;
	}

	const now = new Date().toISOString();
	const normalizedPrefix = KEY_PREFIX.endsWith(":")
		? KEY_PREFIX
		: `${KEY_PREFIX}:`;
	const indexKey = `${normalizedPrefix}index`;

	const previous = FORCE
		? { files: new Map(), reason: "指定了 --force" }
		: await loadPreviousIndex(indexKey);
	if (previous.reason) {
		console.log(`ℹ️ ${previous.reason}，本次全部写入`);
	}

	const indexEntries = [];
	const changed = [];

	for (const relativePath of files.sort()) {
		const normalizedPath = relativePath.replace(/\\/g, "/");
		const content = await readFile(join(postsDir, relativePath));
		const sha256 = createHash("sha256").update(content).digest("hex");
		const key = `${normalizedPrefix}${normalizedPath}`;
		const old = previous.files.get(key);
		const unchanged = old?.sha256 === sha256;

		indexEntries.push({
			key,
			path: normalizedPath,
			size: content.length,
			sha256,
			backedUpAt: unchanged && old.backedUpAt ? old.backedUpAt : now,
		});

		if (!unchanged) {
			changed.push({
				key,
				value: content.toString("utf-8"),
				metadata: {
					path: normalizedPath,
					size: content.length,
					sha256,
					backedUpAt: now,
				},
			});
		}
	}

	const currentKeys = new Set(indexEntries.map((entry) => entry.key));
	const removed = [...previous.files.keys()].filter(
		(key) => !currentKeys.has(key),
	);

	console.log(
		`📦 共 ${indexEntries.length} 篇文章，${changed.length} 篇新增或有改动`,
	);

	if (changed.length === 0 && removed.length === 0) {
		console.log("\n✨ 没有变化，本次不写入 KV");
		return;
	}

	if (changed.length > 0) {
		await bulkPut(changed);
		for (const item of changed) {
			console.log(`✅ 已备份: ${item.metadata.path}`);
		}
	}

	for (const key of removed) {
		console.log(
			`🗑️ 已从索引移除（KV 里的内容保留）: ${key.slice(normalizedPrefix.length)}`,
		);
	}

	// 索引最后写：文章写入失败时索引保留旧哈希，下次运行会重新写这些文章
	await bulkPut([
		{
			key: indexKey,
			value: JSON.stringify(
				{
					version: 2,
					updatedAt: now,
					count: indexEntries.length,
					files: indexEntries,
				},
				null,
				2,
			),
			metadata: { updatedAt: now, count: indexEntries.length },
		},
	]);

	console.log(
		`\n🎉 备份完成：写入 ${changed.length} 篇文章和索引 ${indexKey}，共 ${changed.length + 1} 次写入`,
	);
}

/**
 * 主函数
 */
async function main() {
	try {
		await backupPosts();
	} catch (error) {
		console.error(`\n❌ 备份失败: ${error.message}`);
		process.exit(1);
	}
}

main();
