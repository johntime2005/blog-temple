/**
 * 按键修改 Markdown frontmatter：只改动指定的顶层键，其余内容逐字节保留。
 *
 * 后台 API（functions/api/admin/posts.ts、categories.ts）和 scripts/migrate-post-settings.ts
 * 用它改写仓库里的文章和分类文件。以前后台用一套简化的 YAML 解析器整段重写 frontmatter，
 * 块状列表（tags: 换行 - a）会丢失，行尾注释会混进值里。现在只替换或删除目标键所在的行，
 * 然后重新解析改动前后的两版，确认除了目标键以外没有任何变化，否则拒绝写入。
 *
 * 解析用 js-yaml，与 Astro 读取 frontmatter 时一致（@astrojs/internal-helpers 的 yaml.load），
 * 不加引号的日期会被读成 Date，"2024-01-01T10:00"（缺秒）这类则是字符串——判断必须与 Astro 相同，
 * 否则这里认为合法的文件会让整站构建失败。js-yaml 也比 yaml 包快一个数量级
 * （Workers 免费计划每次请求只有 10ms CPU）。
 *
 * 写入的值保守地输出：字符串只有是简单的英文标识符时才不加引号，其余一律用 JSON 双引号，
 * 避免 "2024-01-01"、"yes"、"012" 之类被读成日期、布尔或数字。
 * 例外是 DATE_KEYS 里的键（published、updated），日期字符串不加引号，才会被读成日期。
 * 每个写入的值都会用 js-yaml 读回来核对：日期键必须读成 Date，其他键必须原样读回。
 */

import * as jsYaml from "js-yaml";

const { load } = jsYaml;

export class FrontmatterEditError extends Error {
	override name = "FrontmatterEditError";
}

/** js-yaml 判断日期的规则（timestamp 类型）。运行时有导出，@types/js-yaml 没有声明 types，这里补上类型 */
const yamlTimestamp: { resolve(data: string): boolean } = (
	jsYaml as unknown as {
		types: { timestamp: { resolve(data: string): boolean } };
	}
).types.timestamp;

/**
 * 不加引号写进 YAML 时，js-yaml（也就是 Astro）会不会把这个字符串读成日期。
 * Sveltia CMS 按 YAML 1.2 写文件，这样的字符串不加引号：2024-01-01 写进去，读出来是 Date。
 */
export function isYamlTimestamp(value: string): boolean {
	return yamlTimestamp.resolve(value);
}

export interface FrontmatterParts {
	/** 文件开头的 BOM（没有则为空串） */
	bom: string;
	/** 开头的 --- 行（含换行） */
	open: string;
	/** 两个 --- 之间的 YAML 文本，每行保留原有换行符 */
	yaml: string;
	/** 结尾的 --- 行（含换行，文件在此结束时可能没有换行） */
	close: string;
	/** 结尾 --- 行之后的正文 */
	body: string;
	/** 文件使用的换行符 */
	eol: "\n" | "\r\n";
}

/** 写入时保持日期类型（不加引号）的键 */
export const DATE_KEYS: readonly string[] = ["published", "updated"];

const KEY_RE = /^[A-Za-z_][\w-]*$/;
const PLAIN_STRING_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const YAML_WORD_RE = /^(?:true|false|null|yes|no|on|off|y|n)$/i;
const DATE_RE =
	/^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

/** 拆出 frontmatter；文件不以 --- 开头或找不到结尾的 --- 时返回 null */
export function splitFrontmatter(content: string): FrontmatterParts | null {
	const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
	const text = content.slice(bom.length);
	const open = text.match(/^---[ \t]*(\r?\n)/);
	if (!open) return null;

	const eol = open[1] === "\r\n" ? "\r\n" : "\n";
	const lines = text.slice(open[0].length).split(/(?<=\n)/);
	let yaml = "";
	for (let i = 0; i < lines.length; i++) {
		if (/^---[ \t]*(?:\r?\n)?$/.test(lines[i])) {
			return {
				bom,
				open: open[0],
				yaml,
				close: lines[i],
				body: lines.slice(i + 1).join(""),
				eol,
			};
		}
		yaml += lines[i];
	}
	return null;
}

export function joinFrontmatter(parts: FrontmatterParts): string {
	return parts.bom + parts.open + parts.yaml + parts.close + parts.body;
}

/** 解析 frontmatter 的 YAML，结果必须是映射（空的 frontmatter 视为空对象） */
export function parseFrontmatterYaml(yaml: string): Record<string, unknown> {
	let data: unknown;
	try {
		data = load(yaml);
	} catch (err) {
		throw new FrontmatterEditError(
			`frontmatter 不是合法的 YAML：${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (data === null || data === undefined) return {};
	if (typeof data !== "object" || Array.isArray(data)) {
		throw new FrontmatterEditError("frontmatter 必须是键值对");
	}
	return data as Record<string, unknown>;
}

/** 读取文件的 frontmatter；没有 frontmatter 时返回 null，YAML 不合法时抛出 FrontmatterEditError */
export function readFrontmatter(
	content: string,
): { data: Record<string, unknown>; parts: FrontmatterParts } | null {
	const parts = splitFrontmatter(content);
	if (!parts) return null;
	return { data: parseFrontmatterYaml(parts.yaml), parts };
}

function renderScalarString(value: string, asDate: boolean): string {
	if (asDate && DATE_RE.test(value)) return value;
	if (PLAIN_STRING_RE.test(value) && !YAML_WORD_RE.test(value)) return value;
	return JSON.stringify(value);
}

/** 把一个值渲染成单行 YAML（数组和对象用流式写法） */
export function renderYamlValue(value: unknown, key?: string): string {
	if (value === null) return "null";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			throw new FrontmatterEditError(`${key ?? "值"} 不是有限的数字`);
		}
		return String(value);
	}
	if (typeof value === "string") {
		return renderScalarString(
			value,
			key !== undefined && DATE_KEYS.includes(key),
		);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => renderYamlValue(item)).join(", ")}]`;
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>).map(
			([k, v]) => `${renderScalarString(k, false)}: ${renderYamlValue(v)}`,
		);
		return entries.length ? `{ ${entries.join(", ")} }` : "{}";
	}
	throw new FrontmatterEditError(`${key ?? "值"} 的类型无法写入 YAML`);
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertKey(key: string): void {
	if (!KEY_RE.test(key) || FORBIDDEN_KEYS.has(key)) {
		throw new FrontmatterEditError(`不支持的字段名：${key}`);
	}
}

/**
 * 把渲染好的一行用 js-yaml 读回来核对，返回 Astro 实际会读到的值。
 * 日期键（published、updated）给的字符串必须读成有效的 Date，其他值必须原样读回。
 */
function readBack(key: string, value: unknown, rendered: string): unknown {
	const parsed = (load(`${key}: ${rendered}`) as Record<string, unknown>)[key];
	if (DATE_KEYS.includes(key) && typeof value === "string") {
		if (!(parsed instanceof Date) || Number.isNaN(parsed.getTime())) {
			throw new FrontmatterEditError(
				`${key} 必须是日期，例如 2024-01-01 或 2024-01-01T10:00:00+08:00（时间要带秒）`,
			);
		}
		return parsed;
	}
	if (canonicalJson(parsed) !== canonicalJson(value)) {
		throw new FrontmatterEditError(
			`${key} 的值写进 YAML 后读回来不一样，无法写入`,
		);
	}
	return parsed;
}

/** 整段生成 frontmatter（新建文件时用），值为 undefined 或 null 的键不写 */
export function stringifyFrontmatter(
	data: Record<string, unknown>,
	eol: "\n" | "\r\n" = "\n",
): string {
	const lines = ["---"];
	for (const [key, value] of Object.entries(data)) {
		if (value === undefined || value === null) continue;
		assertKey(key);
		const rendered = renderYamlValue(value, key);
		readBack(key, value, rendered);
		lines.push(`${key}: ${rendered}`);
	}
	lines.push("---");
	return lines.join(eol) + eol;
}

interface KeyBlock {
	key: string | null;
	start: number;
	/** 不含 */
	end: number;
}

/** 行是否开始一个新的顶层节点：顶格、不是注释、不是空行、不是顶格的列表项 */
function startsTopLevelNode(line: string): boolean {
	if (/^[ \t]/.test(line)) return false;
	const trimmed = line.replace(/\r?\n$/, "");
	if (trimmed === "") return false;
	if (trimmed.startsWith("#")) return false;
	if (/^-(?:[ \t]|$)/.test(trimmed)) return false;
	return true;
}

/** 行是否属于上一个顶层键（缩进的续行、顶格的列表项） */
function continuesBlock(line: string): boolean {
	const trimmed = line.replace(/\r?\n$/, "");
	return /^[ \t]/.test(line) || /^-(?:[ \t]|$)/.test(trimmed);
}

function isBlank(line: string): boolean {
	return line.replace(/\r?\n$/, "").trim() === "";
}

/** 按行切出每个顶层键占据的行区间（续行、块状列表都算在内；夹在键之间的注释和空行不算） */
function findKeyBlocks(lines: string[]): KeyBlock[] {
	const blocks: KeyBlock[] = [];
	let i = 0;
	while (i < lines.length) {
		if (!startsTopLevelNode(lines[i])) {
			i++;
			continue;
		}
		const match = lines[i].match(/^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]|\r?\n|$)/);
		const start = i;
		let end = i + 1;
		let j = i + 1;
		while (j < lines.length) {
			if (continuesBlock(lines[j])) {
				j++;
				end = j;
			} else if (isBlank(lines[j])) {
				j++;
			} else {
				break;
			}
		}
		blocks.push({ key: match ? match[1] : null, start, end });
		i = end;
	}
	return blocks;
}

function canonicalJson(value: unknown): string {
	// Date 单独标记：带引号的 "2024-01-01" 是字符串，不能与真正的日期混为一谈
	if (value instanceof Date) {
		return `date(${Number.isNaN(value.getTime()) ? "invalid" : value.toISOString()})`;
	}
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const keys = Object.keys(value as Record<string, unknown>).sort();
		return `{${keys
			.map(
				(k) =>
					`${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`,
			)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

/**
 * 修改 frontmatter 中的若干顶层键：值为 null 表示删除该键，undefined 表示不动。
 * 已有的键原地替换，新键追加在 frontmatter 末尾，其余内容（顺序、注释、正文）原样保留。
 * 修改结果解析后与预期不一致时抛出 FrontmatterEditError，调用方不应写入。
 */
export function editFrontmatter(
	content: string,
	patch: Record<string, unknown>,
): string {
	return editFrontmatterWithData(content, patch).content;
}

/** 同 editFrontmatter，并返回修改前后解析出的 frontmatter（调用方不必再解析一次） */
export function editFrontmatterWithData(
	content: string,
	patch: Record<string, unknown>,
): {
	content: string;
	before: Record<string, unknown>;
	after: Record<string, unknown>;
} {
	const parts = splitFrontmatter(content);
	if (!parts) {
		throw new FrontmatterEditError("文件没有 frontmatter（应以 --- 开头）");
	}
	const before = parseFrontmatterYaml(parts.yaml);

	const lines = parts.yaml === "" ? [] : parts.yaml.split(/(?<=\n)/);
	const blocks = findKeyBlocks(lines);
	const expected: Record<string, unknown> = { ...before };
	const replacements = new Map<number, string>();
	const removed = new Set<number>();
	const appended: string[] = [];

	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		assertKey(key);
		const matches = blocks.filter((block) => block.key === key);
		if (matches.length > 1) {
			throw new FrontmatterEditError(`frontmatter 中 ${key} 出现了不止一次`);
		}
		const block = matches[0];

		if (value === null) {
			delete expected[key];
			if (block) {
				for (let i = block.start; i < block.end; i++) removed.add(i);
			}
			continue;
		}

		const rendered = renderYamlValue(value, key);
		const parsed = readBack(key, value, rendered);
		expected[key] = parsed;
		// 值没变就不动这一行（保留原来的写法和行尾注释）
		if (
			block &&
			Object.hasOwn(before, key) &&
			canonicalJson(before[key]) === canonicalJson(parsed)
		) {
			continue;
		}
		const line = `${key}: ${rendered}${parts.eol}`;
		if (block) {
			replacements.set(block.start, line);
			for (let i = block.start + 1; i < block.end; i++) removed.add(i);
		} else {
			appended.push(line);
		}
	}

	let yaml = "";
	for (let i = 0; i < lines.length; i++) {
		const replacement = replacements.get(i);
		if (replacement !== undefined) yaml += replacement;
		else if (!removed.has(i)) yaml += lines[i];
	}
	if (appended.length) {
		if (yaml !== "" && !yaml.endsWith("\n")) yaml += parts.eol;
		yaml += appended.join("");
	}

	const after = parseFrontmatterYaml(yaml);
	if (canonicalJson(after) !== canonicalJson(expected)) {
		throw new FrontmatterEditError(
			"无法安全地修改这个文件的 frontmatter（结构过于复杂），请手动编辑",
		);
	}

	return { content: joinFrontmatter({ ...parts, yaml }), before, after };
}
