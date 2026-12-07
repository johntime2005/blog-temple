#!/usr/bin/env node

/**
 * 网站初始化脚本（pnpm init-site）
 *
 * 交互式询问站点与个人信息，写入：
 * - src/config/siteConfig.json：站点设置的唯一来源（siteConfig.ts 只是把它和字体配置合并）
 * - src/config/profileConfig.ts：头像旁的名字、简介和社交链接
 *
 * 每一项留空都表示保持当前值，可以重复运行。
 * astro 的 site、robots.txt 都从 siteConfig.json 的 site_url 派生，无需单独修改。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const SITE_CONFIG_PATH = path.join(rootDir, "src", "config", "siteConfig.json");
const PROFILE_CONFIG_PATH = path.join(
	rootDir,
	"src",
	"config",
	"profileConfig.ts",
);

// 创建命令行交互接口
const rl = readline.createInterface({
	input: process.stdin,
	output: process.stdout,
});
// 用异步迭代器逐行读取：提前到达的行会被缓冲，
// 交互输入和管道输入（printf '...' | pnpm init-site）都能逐题对应
const lines = rl[Symbol.asyncIterator]();

// 提问并返回去掉首尾空白的回答；输入结束时按留空处理
async function question(query) {
	rl.setPrompt(query);
	rl.prompt();
	const { value, done } = await lines.next();
	return done ? "" : value.trim();
}

// 颜色输出辅助函数
const colors = {
	reset: "\x1b[0m",
	bright: "\x1b[1m",
	green: "\x1b[32m",
	yellow: "\x1b[33m",
	blue: "\x1b[34m",
	red: "\x1b[31m",
};

function log(message, color = "reset") {
	console.log(`${colors[color]}${message}${colors.reset}`);
}

function relative(filePath) {
	return path.relative(rootDir, filePath);
}

// 用 Biome 恢复仓库统一的格式（短数组写在一行等）；没装依赖时跳过，不影响内容
function formatWithBiome(filePath) {
	try {
		execFileSync("npx", ["--no-install", "biome", "format", "--write", filePath], {
			cwd: rootDir,
			stdio: "ignore",
		});
	} catch {
		log(`  （未能用 Biome 格式化 ${relative(filePath)}，内容已写入）`, "yellow");
	}
}

/** 修改 siteConfig.json：解析 → 修改 → 写回，值的转义交给 JSON */
function updateSiteConfig(answers) {
	const config = JSON.parse(fs.readFileSync(SITE_CONFIG_PATH, "utf-8"));
	const oldTitle = config.title;

	if (answers.siteUrl) config.site_url = answers.siteUrl.replace(/\/+$/, "");
	if (answers.siteTitle) {
		config.title = answers.siteTitle;
		// 导航栏标题默认与站点标题相同；用户改过的就不动
		if (config.navbar && config.navbar.title === oldTitle) {
			config.navbar.title = answers.siteTitle;
		}
	}
	if (answers.siteSubtitle) config.subtitle = answers.siteSubtitle;
	if (answers.siteDescription) config.description = answers.siteDescription;
	if (answers.themeHue) config.themeColor.hue = answers.themeHue;
	if (answers.bangumiUserId) {
		config.bangumi = { ...config.bangumi, userId: answers.bangumiUserId };
	}

	fs.writeFileSync(
		SITE_CONFIG_PATH,
		`${JSON.stringify(config, null, "\t")}\n`,
		"utf-8",
	);
	formatWithBiome(SITE_CONFIG_PATH);
	log(`✓ 已更新: ${relative(SITE_CONFIG_PATH)}`, "green");
}

/**
 * 修改 profileConfig.ts（TypeScript 源码）：按属性行做正则替换，
 * 新值用 JSON.stringify 生成合法的字符串字面量。没命中的项明确提示，不假装成功。
 */
function updateProfileConfig(answers) {
	const replacements = [];
	// 只匹配一级缩进的 name/bio（links 里的 name 缩进更深），保留行尾逗号
	if (answers.authorName) {
		replacements.push([/^(\tname: )".*"(?=,\s*$)/m, answers.authorName, "名字"]);
	}
	if (answers.authorBio) {
		replacements.push([/^(\tbio: )".*"(?=,\s*$)/m, answers.authorBio, "简介"]);
	}
	if (answers.githubUsername) {
		replacements.push([
			/(url: )"https:\/\/github\.com\/[^"]*"/,
			`https://github.com/${answers.githubUsername}`,
			"GitHub 链接",
		]);
	}
	if (answers.bilibiliUid) {
		replacements.push([
			/(url: )"https:\/\/space\.bilibili\.com\/[^"]*"/,
			`https://space.bilibili.com/${answers.bilibiliUid}`,
			"Bilibili 链接",
		]);
	}
	if (replacements.length === 0) return;

	let content = fs.readFileSync(PROFILE_CONFIG_PATH, "utf-8");
	for (const [pattern, value, label] of replacements) {
		if (!pattern.test(content)) {
			log(
				`! ${relative(PROFILE_CONFIG_PATH)} 中找不到${label}，请手动修改`,
				"yellow",
			);
			continue;
		}
		content = content.replace(
			pattern,
			(_match, prefix) => `${prefix}${JSON.stringify(value)}`,
		);
	}
	fs.writeFileSync(PROFILE_CONFIG_PATH, content, "utf-8");
	log(`✓ 已更新: ${relative(PROFILE_CONFIG_PATH)}`, "green");
}

// 主函数
async function main() {
	log("\n🚀 Firefly 博客初始化向导\n", "bright");
	log("此向导将帮助你配置个性化信息，每一项留空都表示保持当前值\n", "blue");

	// 询问网站信息
	log("=== 网站基本信息 ===\n", "yellow");

	const siteUrl = await question(
		"网站 URL (例如: https://blog.example.com): ",
	);
	const siteTitle = await question("网站标题 (例如: 我的博客): ");
	const siteSubtitle = await question(
		"网站副标题 (例如: 记录生活，分享技术): ",
	);
	const siteDescription = await question("网站描述 (用于 SEO，可以稍长一点): ");

	log("\n=== 个人信息 ===\n", "yellow");

	const authorName = await question("你的名字/昵称: ");
	const authorBio = await question("个人简介 (一句话介绍自己): ");
	const githubUsername = await question("GitHub 用户名: ");
	const bilibiliUid = await question("Bilibili UID: ");
	const bangumiUserId = await question("Bangumi 用户 ID: ");

	log("\n=== 主题配置 ===\n", "yellow");

	const themeHueInput = await question(
		"主题色色相 (0-360，155 绿色系，200 蓝色系，0 红色系): ",
	);

	rl.close();

	let themeHue;
	if (themeHueInput) {
		const hue = Number(themeHueInput);
		if (Number.isInteger(hue) && hue >= 0 && hue <= 360) {
			themeHue = hue;
		} else {
			log(`! 主题色色相 "${themeHueInput}" 无效（应为 0-360 的整数），已跳过`, "yellow");
		}
	}

	if (siteUrl && !/^https?:\/\//.test(siteUrl)) {
		log(`✗ 网站 URL 需要以 http:// 或 https:// 开头：${siteUrl}`, "red");
		process.exit(1);
	}

	log("\n\n开始更新配置文件...\n", "bright");

	const answers = {
		siteUrl,
		siteTitle,
		siteSubtitle,
		siteDescription,
		authorName,
		authorBio,
		githubUsername,
		bilibiliUid,
		bangumiUserId,
		themeHue,
	};
	updateSiteConfig(answers);
	updateProfileConfig(answers);

	// 完成提示
	log("\n\n✨ 初始化完成！\n", "green");

	log("下一步操作：", "yellow");
	log("  1. 运行 `pnpm dev` 预览更改", "blue");
	log("  2. 运行 `pnpm build` 构建生产版本", "blue");
	log("  3. 部署到 Cloudflare Pages", "blue");

	log("\n💡 提示：", "yellow");
	log("  - 更多站点设置在 src/config/siteConfig.json，其他配置在 src/config/*.ts", "blue");
	log("  - 替换 public/assets/images/ 下的图片文件", "blue");
	log("  - 在 src/content/posts/ 下创建你的第一篇文章（pnpm new-post <文件名>）", "blue");
}

// 运行主函数
main().catch((error) => {
	log("\n✗ 初始化过程中出现错误", "red");
	console.error(error);
	process.exit(1);
});
