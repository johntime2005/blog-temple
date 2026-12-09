/**
 * Sveltia CMS 的配置（/admin/config.yml，由 src/pages/admin/config.yml.ts 在构建期输出）。
 *
 * 单独放在这里、不依赖 astro:*、import.meta.glob 和路径别名，是为了让
 * tests/content-contract.test.mjs 直接生成同一份配置：它按配置里的每个字段，
 * 把 CMS 可能写出的值走一遍「Sveltia 写 YAML → Astro 读 YAML → content.config.ts 校验」，
 * CMS 与 schema 对不上时测试失败，而不是等到发文章时整站构建失败。
 */

import type { PostAccessLevel, PostVisibility } from "./post-settings";

interface DirConfig {
	label: string;
	singular: string;
	create: boolean;
}

// Git submodule 目录无法通过主仓库的 GitHub API 管理，必须排除
const SUBMODULE_DIRS = ["diary"];

const knownDirs: Record<string, DirConfig> = {
	tutorials: { label: "📖 教程文章", singular: "教程", create: true },
};

/** 从文章文件路径（/src/content/posts/ 开头）算出有文章的子目录，排除 submodule */
export function listPostSubdirs(filePaths: readonly string[]): string[] {
	const dirs = new Set<string>();
	for (const filePath of filePaths) {
		const rel = filePath.replace("/src/content/posts/", "");
		const segments = rel.split("/");
		if (segments.length > 1) {
			const dir = segments.slice(0, -1).join("/");
			// 跳过 submodule 目录（它们属于不同的 Git 仓库）
			const isSubmodule = SUBMODULE_DIRS.some(
				(sm) => dir === sm || dir.startsWith(`${sm}/`),
			);
			if (!isSubmodule) {
				dirs.add(dir);
			}
		}
	}
	return Array.from(dirs).sort();
}

function getDirConfig(dir: string): DirConfig {
	if (knownDirs[dir]) return knownDirs[dir];
	const name = dir.split("/").pop() || dir;
	return {
		label: `📁 ${name.charAt(0).toUpperCase() + name.slice(1)}`,
		singular: name,
		create: true,
	};
}

function toCollectionName(dir: string): string {
	return dir.replace(/\//g, "-");
}

/*
 * 可继承的设置（规则见 src/utils/post-settings.ts）：文章写了这一项就用文章的，没写用所属分类的，
 * 分类也没写用全站默认值。所以在 CMS 里「不选」必须等于不写进文件：
 * - 这些字段都是 required: false、没有 default，配合 output.omit_empty_optional_fields，
 *   空字符串和 null 在保存时直接省略；
 * - 布尔项不能用 boolean 开关：它总会写入 true/false（新建的文章也会写 false），文章就没法跟随分类了。
 *   改用只有「是 / 否」两个选项的 select：没选时什么都不写，选了写入真正的 YAML 布尔值。
 *   第一个选项必须是布尔值（Sveltia 按第一个选项的类型转换取值），也不能再加空选项（0.176.0 会把它存成 false）。
 *   代价是选过之后在 CMS 里改不回「不选」，hint 里写明怎么改回去；
 * - 枚举项的第一个选项是空字符串，选它就等于不写，可以在 CMS 里改回跟随分类。
 */

/** YAML 双引号字符串：JSON 字符串就是合法的 YAML 双引号标量，文案里有引号、反斜杠也不会写坏配置 */
function yamlString(value: string): string {
	return JSON.stringify(value);
}

/** 布尔项：只有「是 / 否」两个选项、没有默认值的 select */
function booleanSelectField(label: string, name: string, hint: string): string {
	return `      - { label: ${yamlString(label)}, name: "${name}", widget: "select", required: false, options: [{ label: "是", value: true }, { label: "否", value: false }], hint: ${yamlString(hint)} }`;
}

/** 枚举项：第一个选项的值是空字符串，表示不写（保存时省略） */
function enumSelectField(
	label: string,
	name: string,
	unsetLabel: string,
	options: Record<string, string>,
	hint: string,
): string {
	return [
		`      - label: ${yamlString(label)}`,
		`        name: "${name}"`,
		'        widget: "select"',
		"        required: false",
		"        options:",
		`          - { label: ${yamlString(unsetLabel)}, value: "" }`,
		...Object.entries(options).map(
			([value, optionLabel]) =>
				`          - { label: ${yamlString(optionLabel)}, value: ${yamlString(value)} }`,
		),
		`        hint: ${yamlString(hint)}`,
	].join("\n");
}

/**
 * 不是 YAML 日期的写法（与 js-yaml 的 timestamp 类型的两个正则一致），给 CMS 字段的 pattern 用。
 * Sveltia 按 YAML 1.2 写文件，日期样式的字符串不加引号，Astro（js-yaml）会把它读成 Date。
 * 分类名不能这样：文章的「分类」引用它时也不加引号，读出来是 Date，与分类名对不上（schema 也不放宽这两个字段）。
 * Sveltia 编译正则时不带 u 标志。
 */
const NOT_YAML_TIMESTAMP_PATTERN =
	"^(?![0-9]{4}-[0-9]{2}-[0-9]{2}$)(?![0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \\t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]*)?(?:[ \\t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?$)";

/** 加密 ID：不能以数字开头，否则 2024-01-01、0123 之类的值写进 YAML 后可能被读成日期或数字，构建失败 */
function encryptionIdField(hint: string): string {
	// 与 src/content.config.ts 的规则一致（不能有空白和控制字符、最长 100 个字符），再加上不能以数字开头
	// （Sveltia 不加引号写入，数字开头的值可能被读成日期或数字）。Sveltia 编译正则时不带 u 标志，所以用 \x 范围
	return `      - { label: "加密 ID", name: "encryptionId", widget: "string", required: false, pattern: ['^(?:[^0-9\\s\\x00-\\x1f\\x7f-\\x9f][^\\s\\x00-\\x1f\\x7f-\\x9f]{0,99})?$', "不能以数字开头，不能有空格，最长 100 个字符"], hint: ${yamlString(hint)} }`;
}

const VISIBILITY_OPTIONS: Record<PostVisibility, string> = {
	public: "public（公开）",
	unlisted: "unlisted（不出现在列表里，知道链接即可访问）",
	private: "private（正文加密，只有站长能看）",
};

// 目前没有会员体系：Functions 读不到文章的访问级别，解密密钥只发给站长，
// 所以 members-only 和 restricted 实际上都只有站长能看
const ACCESS_LEVEL_OPTIONS: Record<PostAccessLevel, string> = {
	public: "public（公开）",
	"members-only": "members-only（目前只有站长能看）",
	restricted: "restricted（只有站长能看）",
};

const NOT_LISTED_HINT =
	"unlisted 和 private 都不出现在首页、归档、搜索、RSS 等任何列表";
const ACCESS_LEVEL_HINT =
	"非 public 时正文加密、不出现在任何列表；目前没有会员体系，members-only 和 restricted 一样只有站长登录后能看";
const NOT_SYNCED_HINT =
	"草稿、不公开列出的文章，以及加密、私密、带密码的文章无论如何都不同步";

/** 布尔项选过之后，Sveltia 不提供「不选」（有 false 选项时不加空选项），只能在别处删掉 */
const POST_RESET_HINT =
	"选过之后想改回跟随分类：删掉文件里的这一行（也可以用后台接口 /api/admin/posts 的 set-settings 把它设成 null）";

/** 文章上的可继承设置（顺序同 POST_SETTING_SPECS） */
const inheritablePostFields = [
	enumSelectField(
		"可见性",
		"visibility",
		"跟随分类",
		VISIBILITY_OPTIONS,
		`不选或选「跟随分类」= 用分类的设置；分类也没设 = public。${NOT_LISTED_HINT}`,
	),
	enumSelectField(
		"访问级别",
		"accessLevel",
		"跟随分类",
		ACCESS_LEVEL_OPTIONS,
		`不选或选「跟随分类」= 用分类的设置；分类也没设 = public。${ACCESS_LEVEL_HINT}`,
	),
	booleanSelectField(
		"加密文章",
		"encrypted",
		`不选 = 跟随分类；分类也没设 = 否。加密后正文不公开、不出现在任何列表：有加密 ID 时凭 KV 里该 ID 的密码解锁，没有时只有站长能看。文章自己设了「私密」或非公开的访问级别时，只有文章自己填的加密 ID 才能解锁它，分类的密码不行。${POST_RESET_HINT}`,
	),
	encryptionIdField(
		"KV 里文章密码的 ID（不是密码本身，会出现在公开页面里；密码用 pnpm manage-password set <ID> <密码> 设置，或在后台「加密」页给单篇文章生成），只在加密时起作用。留空 = 跟随分类（分类填了就与该分类下的其他加密文章共用一个密码）；分类也没填 = 无，加密文章只有站长能看",
	),
	booleanSelectField(
		"从主页隐藏",
		"hideFromHome",
		`不选 = 跟随分类（分类的「在主页显示」取反）；分类也没设 = 否。${POST_RESET_HINT}`,
	),
	booleanSelectField(
		"从归档隐藏",
		"hideFromArchive",
		`不选 = 跟随分类；分类也没设 = 否。选「是」后不在归档页显示。${POST_RESET_HINT}`,
	),
	booleanSelectField(
		"从搜索隐藏",
		"hideFromSearch",
		`不选 = 跟随分类；分类也没设 = 否。选「是」后不进站内搜索。${POST_RESET_HINT}`,
	),
	booleanSelectField(
		"在侧边栏显示",
		"showInWidget",
		`不选 = 跟随分类；分类也没设 = 是。选「否」后不出现在侧边栏的日历、推荐文章等小组件里。${POST_RESET_HINT}`,
	),
	booleanSelectField(
		"禁止搜索引擎索引",
		"seoNoIndex",
		`不选 = 跟随分类；分类也没设 = 否。选「是」后页面带 noindex，也不进 sitemap。${POST_RESET_HINT}`,
	),
	booleanSelectField(
		"禁止搜索引擎跟踪链接",
		"seoNoFollow",
		`不选 = 跟随分类；分类也没设 = 否。选「是」后页面带 nofollow。${POST_RESET_HINT}`,
	),
	booleanSelectField(
		"允许评论",
		"comment",
		`不选 = 跟随分类；分类也没设 = 是。加密、私密或带密码的文章无论如何都不显示评论区。${POST_RESET_HINT}`,
	),
	booleanSelectField(
		"同步到公开仓库",
		"syncToPublic",
		`不选 = 跟随分类；分类也没设 = 否。选「是」后，push 到 main 时把这篇的 Markdown 原文同步到公开模板仓库；${NOT_SYNCED_HINT}。${POST_RESET_HINT}`,
	),
].join("\n");

/**
 * 分类上的文章默认设置：字段名与文章相同，只有首页一项用 showInHome（对应文章 hideFromHome 取反），
 * 分类上没有 hideFromHome。顺序与后台新建分类时写入的顺序一致（functions/api/admin/categories.ts）。
 */
const categoryDefaultFields = [
	booleanSelectField(
		"在主页显示",
		"showInHome",
		"该分类下没单独设置「从主页隐藏」的文章是否在首页显示。不选 = 全站默认（是）",
	),
	enumSelectField(
		"可见性",
		"visibility",
		"全站默认（public）",
		VISIBILITY_OPTIONS,
		`该分类下没单独设置可见性的文章用这里的值。${NOT_LISTED_HINT}`,
	),
	enumSelectField(
		"访问级别",
		"accessLevel",
		"全站默认（public）",
		ACCESS_LEVEL_OPTIONS,
		`该分类下没单独设置访问级别的文章用这里的值。${ACCESS_LEVEL_HINT}`,
	),
	booleanSelectField(
		"加密文章",
		"encrypted",
		"该分类下没单独设置「加密文章」的文章是否加密。不选 = 全站默认（否）。再填下面的加密 ID，整个分类共用一个密码；不填则只有站长能看",
	),
	encryptionIdField(
		"该分类下加密文章共用的 KV 密码 ID（不是密码本身，会出现在公开页面里；密码用 pnpm manage-password set <ID> <密码> 设置），文章自己填了以文章为准。留空 = 无，加密文章只有站长能看",
	),
	booleanSelectField(
		"从归档隐藏",
		"hideFromArchive",
		"该分类下没单独设置的文章是否从归档页隐藏。不选 = 全站默认（否）",
	),
	booleanSelectField(
		"从搜索隐藏",
		"hideFromSearch",
		"该分类下没单独设置的文章是否从站内搜索隐藏。不选 = 全站默认（否）",
	),
	booleanSelectField(
		"在侧边栏显示",
		"showInWidget",
		"该分类下没单独设置的文章是否出现在侧边栏的日历、推荐文章等小组件里。不选 = 全站默认（是）",
	),
	booleanSelectField(
		"禁止搜索引擎索引",
		"seoNoIndex",
		"该分类下没单独设置的文章是否带 noindex（也不进 sitemap）。不选 = 全站默认（否）",
	),
	booleanSelectField(
		"禁止搜索引擎跟踪链接",
		"seoNoFollow",
		"该分类下没单独设置的文章是否带 nofollow。不选 = 全站默认（否）",
	),
	booleanSelectField(
		"允许评论",
		"comment",
		"该分类下没单独设置的文章是否显示评论区。不选 = 全站默认（是）",
	),
	booleanSelectField(
		"同步到公开仓库",
		"syncToPublic",
		`决定这个分类文件本身是否同步到公开模板仓库，也是该分类下没单独设置的文章的默认值。不选 = 全站默认（否）。${NOT_SYNCED_HINT}`,
	),
].join("\n");

export interface CmsConfigOptions {
	/** 站点正式地址，不带结尾的 / */
	origin: string;
	/** 文章所在的子目录（listPostSubdirs 的结果），每个目录生成一个集合 */
	subdirs: readonly string[];
}

/** 生成 Sveltia CMS 的 config.yml 全文 */
export function buildCmsConfig({ origin, subdirs }: CmsConfigOptions): string {
	const postFieldsBody = `      # === 基础信息 ===
      - { label: "标题", name: "title", widget: "string", required: true }
      - { label: "发布日期", name: "published", widget: "datetime", date_format: "YYYY-MM-DD", time_format: false, format: "YYYY-MM-DD", required: true }
      - { label: "更新日期", name: "updated", widget: "datetime", date_format: "YYYY-MM-DD", time_format: false, format: "YYYY-MM-DD", required: false }
      - { label: "简介", name: "description", widget: "text", required: false, default: "" }
      - { label: "封面图", name: "image", widget: "image", required: false, hint: "可选：文章封面图片" }
      - { label: "正文", name: "body", widget: "markdown", required: true, modes: [rich_text, raw], editor_components: [code-block, image] }

      # === 分类与标签 ===
      - { label: "分类", name: "category", widget: "relation", collection: "categories", value_field: "title", search_fields: ["title"], display_fields: ["title"], required: false, hint: "下面「可继承的设置」里没选的项，都按这个分类的设置生效" }
      - { label: "标签", name: "tags", widget: "list", allow_add: true, default: [], required: false }

      # === 文章状态 ===
      - { label: "草稿", name: "draft", widget: "boolean", default: false }
      - { label: "置顶", name: "pinned", widget: "boolean", default: false }

      # === 可继承的设置（不选 = 跟随分类） ===
      # 没选的项不写进文件，按所属分类的同名设置生效；分类也没设，用全站默认值（src/utils/post-settings.ts）。
      # 选了的项只对这一篇生效，分类上的同一项对它不再起作用。
${inheritablePostFields}

      # === 排序与推荐 ===
      - { label: "自定义排序", name: "customOrder", widget: "number", value_type: "int", required: false, hint: "数字越小越靠前，留空则按默认排序" }
      - { label: "推荐级别", name: "featuredLevel", widget: "number", value_type: "int", min: 0, max: 5, step: 1, default: 0, required: false, hint: "0 到 5 的整数，0 为不推荐" }

      # === 布局控制 ===
      - label: "文章布局"
        name: "postLayout"
        widget: "select"
        options: ["default", "wide", "fullscreen", "no-sidebar"]
        default: "default"
        required: false

      # === 多语言与作者 ===
      - { label: "文章语言", name: "lang", widget: "string", required: false, default: "", hint: "留空继承站点语言" }
      - { label: "作者", name: "author", widget: "string", required: false, default: "" }

      # === 许可证 ===
      - { label: "来源链接", name: "sourceLink", widget: "string", required: false, default: "" }
      - { label: "许可证名称", name: "licenseName", widget: "string", required: false, default: "" }
      - { label: "许可证链接", name: "licenseUrl", widget: "string", required: false, default: "" }`;

	const postFields = `    fields:
${postFieldsBody}`;

	// 可见性、加密都是可继承的设置：按字段分组、筛选只看文章自己写的值，跟随分类的文章不算在内
	const viewConfig = `    view_groups:
      - label: "按分类"
        field: "category"
      - label: "按年份"
        field: "published"
        pattern: "\\\\d{4}"
      - label: "草稿状态"
        field: "draft"
      - label: "可见性（文章自己设置的）"
        field: "visibility"

    view_filters:
      - label: "仅草稿"
        field: "draft"
        pattern: true
      - label: "仅已发布"
        field: "draft"
        pattern: false
      - label: "已加密（文章自己设置的）"
        field: "encrypted"
        pattern: true
      - label: "已置顶"
        field: "pinned"
        pattern: true`;

	const dirCollections = subdirs
		.map((dir) => {
			const cfg = getDirConfig(dir);
			const name = toCollectionName(dir);
			return `  - name: "${name}"
    label: "${cfg.label}"
    label_singular: "${cfg.singular}"
    folder: "src/content/posts/${dir}"
    create: ${cfg.create}
    slug: "{{slug}}"
    preview_path: "posts/{{slug}}"
    summary: "{{title}} ({{published}})"
${postFields}

${viewConfig}`;
		})
		.join("\n\n");

	const rootCollection = `  - name: "posts"
    label: "📝 其他文章"
    label_singular: "文章"
    folder: "src/content/posts"
    create: true
    slug: "{{slug}}"
    preview_path: "posts/{{slug}}"
    summary: "{{title}} ({{published}})"
${postFields}

${viewConfig}`;

	// Sveltia 没有目录管理 UI（嵌套集合官方推迟到 2.0），
	// 借 path 模板让首篇文章落到新目录，Git 提交时目录随之创建
	const newFolderCollection = `  - name: "new-folder"
    label: "📂 新建文件夹"
    label_singular: "新文件夹文章"
    folder: "src/content/posts"
    create: true
    slug: "{{slug}}"
    path: "{{fields.dir}}/{{slug}}"
    preview_path: "posts/{{slug}}"
    summary: "{{title}} ({{published}})"
    fields:
      - { label: "文件夹名", name: "dir", widget: "string", required: true, hint: "输入新文件夹名（建议英文小写加连字符，如 life-notes），保存后文章会创建在 posts/该文件夹/ 下，下次部署后左侧会出现对应的文件夹列表。此入口仅用于新建，编辑已有文章请到对应文件夹列表操作。" }
${postFieldsBody}

${viewConfig}`;

	const configTemplate = `# Sveltia CMS 配置文件
# 文档: https://sveltiacms.app/en/docs/config-basics

backend:
  name: github
  repo: johntime2005/blog
  branch: main
  base_url: ${origin}
  auth_endpoint: /auth/login/

# 媒体文件配置
media_folder: "public/assets/images"
public_folder: "/assets/images"
media_library:
  max_file_size: 10240000
  folder_support: true

# 站点配置
site_url: ${origin}
display_url: ${origin}

# Sveltia CMS 自定义选项
logo:
  src: /favicon/favicon-light-128.png

# 保存时省略没填的可选字段（空字符串、null、空列表、空对象；false 和 0 照常写入）。
# 可继承的设置靠它做到「不选 = 不写进文件 = 跟随分类」。
# 必须写在 output 下面：0.176.0 不认写在顶层的同名选项。
output:
  omit_empty_optional_fields: true

collections:
${dirCollections}

${rootCollection}

${newFolderCollection}

  # 全局设置
  - name: "settings"
    label: "全局设置"
    files:
      - label: "同步设置（已不使用）"
        name: "sync_config"
        file: "src/data/syncConfig.json"
        fields:
          - label: "公开分类列表"
            name: "publicCategories"
            widget: "list"
            hint: "已不起作用：同步脚本（scripts/sync-public.js）不读这个文件。分类和文章是否同步到公开仓库，由它们各自的「同步到公开仓库」决定，文章没设时跟随分类。"
            default: ["tutorials"]

  # 友链管理
  - name: "friends"
    label: "友链管理"
    files:
      - label: "友情链接页面说明"
        name: "friends_page"
        file: "src/content/spec/friends.md"
        fields:
          - { label: "标题", name: "title", widget: "string", default: "友情链接" }
          - { label: "描述", name: "description", widget: "string", default: "与优秀的朋友们一起成长" }
          - { label: "页面内容", name: "body", widget: "markdown", hint: "编辑友链页面的 Markdown 内容", modes: [rich_text, raw] }
      - label: "友链配置"
        name: "friends_config"
        file: "src/data/friends.json"
        fields:
          - label: "展示列数"
            name: "columns"
            widget: "select"
            options: [2, 3]
            default: 2
            value_type: "int"
            hint: "设置在友情链接页面显示为几列"
          - label: "链接列表"
            name: "friends"
            widget: "list"
            summary: "{{fields.title}} - {{fields.siteurl}}"
            hint: "由于博客程序本身构建为静态网页方案，且为避免开发环境下的一些编译依赖错误，当你要在下方列表新建一条友情链接时，建议先填写完“标题”和“链接”再提供其他信息。另外，添加、修改友链等配置都需要重新打包部署。"
            fields:
              - { label: "标题", name: "title", widget: "string", required: true, hint: "友链名称" }
              - { label: "头像链接", name: "imgurl", widget: "string", required: true, hint: "建议使用 HTTPS 链接" }
              - { label: "一句话描述", name: "desc", widget: "string", required: true }
              - { label: "站点链接", name: "siteurl", widget: "string", required: true, hint: "站点的完整 URL，例如 https://example.com" }
              - { label: "标签", name: "tags", widget: "list", required: false, default: ["Blog"], hint: "可选的标签列表" }
              - { label: "权重", name: "weight", widget: "number", value_type: "int", default: 10, hint: "排序权重，数字越大排序越靠前" }
              - { label: "启用", name: "enabled", widget: "boolean", default: true, hint: "取消勾选可以暂时隐藏该友链，而无需删除" }

  # 关于页面
  - name: "about"
    label: "关于页面"
    files:
      - label: "关于我"
        name: "about"
        file: "src/content/spec/about.md"
        fields:
          - { label: "页面内容", name: "body", widget: "markdown", hint: "编辑关于页面的 Markdown 内容", modes: [rich_text, raw] }

  # 类别管理
  - name: "categories"
    label: "文章类别"
    label_singular: "类别"
    folder: "src/content/categories"
    create: true
    # 不允许在 CMS 里删分类：跟随这个分类的文章会退回全站默认值（公开），CMS 删除前不会提醒。
    # 要删请用后台「分类管理」（带保护设置的分类会先要求确认），或直接改仓库
    delete: false
    slug: "{{slug}}"
    extension: "md"
    format: "frontmatter"
    summary: "{{title}} - {{description}}"
    sortable_fields: ["order", "title"]
    fields:
      - { label: "类别名称", name: "title", widget: "string", required: true, pattern: [${yamlString(NOT_YAML_TIMESTAMP_PATTERN)}, "分类名称不能是日期格式（例如 2024-01-01）"], hint: "分类的显示名称。文章的「分类」填的就是它，并按它继承分类的设置。改名不会同步改文章：仍写着旧名称的文章不再继承这个分类，如果分类设了私密、非公开访问级别或加密，它们会变成公开的明文文章。要改名，先把这些文章的分类改成新名称，或在文章里写上它们自己的保护设置" }
      - { label: "类别标识", name: "slug", widget: "string", required: false, hint: "URL友好的标识" }
      - { label: "描述", name: "description", widget: "string", required: true, hint: "简短描述" }
      - { label: "排序权重", name: "order", widget: "number", default: 99, value_type: "int" }
      - { label: "图标", name: "icon", widget: "string", required: false, default: "material-symbols:folder" }
      - { label: "颜色", name: "color", widget: "color", required: false, default: "#3b82f6" }
      - { label: "在导航栏显示", name: "showInNavbar", widget: "boolean", default: false }
      - { label: "自定义链接", name: "customLink", widget: "string", required: false }

      # === 该分类下文章的默认设置（文章自己设置了以文章为准；不选 = 全站默认） ===
${categoryDefaultFields}
`;

	return configTemplate;
}
