<script lang="ts">
import Icon from "@iconify/svelte";
import { getToken } from "@/utils/auth-client";

interface CategoryInfo {
	id: string;
	name: string;
	slug: string;
	icon: string;
	description: string;
	showInHome: boolean;
	showInNavbar: boolean;
	syncToPublic: boolean;
	encrypted: boolean;
	order: number;
	color: string;
	customLink?: string;
	postCount: number;
}

interface Props {
	categories: CategoryInfo[];
}

type ToggleField = "showInHome" | "showInNavbar" | "syncToPublic" | "encrypted";

/**
 * 编辑表单能改的字段。服务端（functions/api/admin/categories.ts）只改请求里出现的字段，
 * 所以保存时只发改过的：页面上的分类数据是上次部署时的静态快照，把整个对象发回去，
 * 会把之后在 CMS 或别处改过的值悄悄改回旧值。
 */
const EDITABLE_FIELDS = [
	"name",
	"description",
	"icon",
	"color",
	"order",
	"customLink",
	"showInHome",
	"showInNavbar",
	"syncToPublic",
	"encrypted",
] as const;

/** 可以留空的文本字段：清空时发 null，删掉分类文件里的这一项（构建时用默认值） */
const CLEARABLE_FIELDS = new Set<string>(["icon", "color", "customLink"]);

let { categories }: Props = $props();

// Category state
let localCategories = $state<CategoryInfo[]>([]);
let editingId = $state<string | null>(null);
let editDraft = $state<CategoryInfo | null>(null);
let isCreating = $state(false);
let newCategoryDraft = $state<CategoryInfo>(makeEmptyCategory());

// UI state
let isProcessing = $state(false);
let toastMessage = $state("");
let toastType = $state<"success" | "error">("success");
let deleteConfirmId = $state<string | null>(null);

let sortedCategories = $derived(
	[...localCategories].sort((a, b) => a.order - b.order),
);

let totalPosts = $derived(
	localCategories.reduce((sum, c) => sum + c.postCount, 0),
);

// Init local state from props
localCategories = categories.map((c) => ({ ...c }));

function makeEmptyCategory(): CategoryInfo {
	return {
		id: "",
		name: "",
		slug: "",
		icon: "material-symbols:folder",
		description: "",
		showInHome: true,
		showInNavbar: false,
		syncToPublic: false,
		encrypted: false,
		order: localCategories.length + 1,
		color: "#3b82f6",
		customLink: "",
		postCount: 0,
	};
}

// 鉴权由父组件 UnifiedAdmin 统一处理（进入本组件即已是管理员）；
// 服务端 /api/admin/* 由 _middleware.ts 统一校验凭证。

// ──────────────────────────────────
// Toast
// ──────────────────────────────────
function showToast(message: string, type: "success" | "error" = "success") {
	toastMessage = message;
	toastType = type;
	setTimeout(() => {
		toastMessage = "";
	}, 4000);
}

// ──────────────────────────────────
// API helpers
// ──────────────────────────────────
async function apiCall(
	action: string,
	payload: Record<string, unknown> = {},
): Promise<{ success: boolean; message?: string; data?: unknown }> {
	try {
		const send = (extra: Record<string, unknown> = {}) =>
			fetch("/api/admin/categories", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action,
					token: getToken(),
					...payload,
					...extra,
				}),
			});
		let response = await send();
		let result = await response.json();
		// 改名、删除带保护设置的分类时服务端要求确认：跟随这个分类的文章会变成公开的
		if (
			response.status === 409 &&
			typeof result.message === "string" &&
			result.message.includes("confirm: true")
		) {
			const reason = result.message
				.replace(/；?确认要这样做请带上 confirm: true。?$/, "")
				.trim();
			if (!window.confirm(`${reason}\n\n仍要继续吗？`)) {
				return { success: false, message: "已取消" };
			}
			response = await send({ confirm: true });
			result = await response.json();
		}
		return result;
	} catch {
		return {
			success: false,
			message:
				"网络错误，请检查 API 是否可用（开发模式下 Cloudflare Functions 不可用）",
		};
	}
}

// ──────────────────────────────────
// CRUD operations
// ──────────────────────────────────
function startEditing(category: CategoryInfo) {
	editingId = category.id;
	editDraft = { ...category };
}

function cancelEditing() {
	editingId = null;
	editDraft = null;
}

/** 文本字段没填时可能是 undefined，也可能是空串，两者视为相同 */
function isSameValue(a: unknown, b: unknown): boolean {
	return (a ?? "") === (b ?? "");
}

/** 编辑后与编辑前不同的字段，就是要发给服务端的补丁 */
function getChangedFields(
	original: CategoryInfo,
	draft: CategoryInfo,
): Record<string, unknown> {
	const changes: Record<string, unknown> = {};
	for (const field of EDITABLE_FIELDS) {
		const value = draft[field];
		if (isSameValue(original[field], value)) continue;
		changes[field] = CLEARABLE_FIELDS.has(field) && !value ? null : value;
	}
	return changes;
}

async function saveCategory() {
	if (!editDraft) return;
	const draft = { ...editDraft };
	const original = localCategories.find((c) => c.id === draft.id);
	if (!original) {
		cancelEditing();
		return;
	}
	if (!draft.name.trim()) {
		showToast("分类名称不能为空", "error");
		return;
	}
	// 数字输入框清空后是 null
	if (typeof draft.order !== "number" || !Number.isFinite(draft.order)) {
		showToast("排序必须是数字", "error");
		return;
	}
	const changes = getChangedFields(original, draft);
	if (Object.keys(changes).length === 0) {
		showToast("没有修改");
		cancelEditing();
		return;
	}

	isProcessing = true;
	// 按 slug 定位分类文件：改名后标题对不上，slug 不变
	const result = await apiCall("update", {
		categoryId: original.id,
		slug: original.slug,
		category: changes,
	});
	if (result.success) {
		const idx = localCategories.findIndex((c) => c.id === draft.id);
		if (idx !== -1) localCategories[idx] = draft;
		showToast(result.message || "分类已更新");
		// 请求期间可能已经切到别的分类编辑，只关掉本分类的编辑状态
		if (editingId === draft.id) cancelEditing();
	} else {
		showToast(result.message || "保存失败，请尝试在 CMS 中编辑", "error");
	}
	isProcessing = false;
}

function startCreating() {
	isCreating = true;
	newCategoryDraft = makeEmptyCategory();
	newCategoryDraft.order = localCategories.length + 1;
}

function cancelCreating() {
	isCreating = false;
}

async function createCategory() {
	if (!newCategoryDraft.name.trim()) {
		showToast("分类名称不能为空", "error");
		return;
	}
	isProcessing = true;
	const slug =
		newCategoryDraft.slug ||
		newCategoryDraft.name.toLowerCase().replace(/\s+/g, "-");
	const category = { ...newCategoryDraft, slug, id: slug };
	const result = await apiCall("create", { category });
	if (result.success) {
		localCategories = [...localCategories, category];
		showToast(result.message || "分类已创建");
		cancelCreating();
	} else {
		showToast(result.message || "创建失败", "error");
	}
	isProcessing = false;
}

async function deleteCategory(id: string) {
	isProcessing = true;
	// 分类文件按 slug 定位（src/content/categories/<slug>.md），一并传给服务端
	const target = localCategories.find((c) => c.id === id);
	const result = await apiCall("delete", {
		categoryId: id,
		slug: target?.slug,
	});
	if (result.success) {
		localCategories = localCategories.filter((c) => c.id !== id);
		showToast(result.message || "分类已删除");
	} else {
		showToast(result.message || "删除失败", "error");
	}
	deleteConfirmId = null;
	isProcessing = false;
}

// ──────────────────────────────────
// Toggle helpers (quick-save)
// ──────────────────────────────────
/** 只改本地某个分类的一项（按 id 重新查找，期间列表可能已经变过） */
function setLocalField(id: string, field: ToggleField, value: boolean) {
	const idx = localCategories.findIndex((c) => c.id === id);
	if (idx !== -1) {
		localCategories[idx] = { ...localCategories[idx], [field]: value };
	}
	if (editDraft && editDraft.id === id) {
		editDraft = { ...editDraft, [field]: value };
	}
}

async function toggleField(category: CategoryInfo, field: ToggleField) {
	const previous = category[field];
	const value = !previous;
	setLocalField(category.id, field, value);

	// 只发这一项：其他字段可能已在 CMS 里改过，页面上的快照不一定是最新的
	const result = await apiCall("update", {
		categoryId: category.id,
		slug: category.slug,
		category: { [field]: value },
	});
	if (result.success) {
		showToast(result.message || "已保存");
	} else {
		// 失败时只把这一项改回去，不影响期间对其他项的修改
		setLocalField(category.id, field, previous);
		showToast(`保存失败：${result.message || "API 不可用"}`, "error");
	}
}

function getIconColor(color: string) {
	return color || "#3b82f6";
}
</script>

<!-- 鉴权由父组件 UnifiedAdmin 保证，这里直接渲染管理器 -->
<div class="category-manager">
		<!-- Toast -->
		{#if toastMessage}
			<div class="toast toast-{toastType}">
				<Icon
					icon={toastType === "success"
						? "material-symbols:check-circle-outline"
						: "material-symbols:error-outline"}
				/>
				<span>{toastMessage}</span>
			</div>
		{/if}

		<!-- Header -->
		<div class="manager-header card-base">
			<div class="header-content">
				<h1 class="header-title">
					<Icon icon="material-symbols:category" />
					<span>内容集合管理</span>
				</h1>
				<div class="header-stats">
					<span class="stat-item">
						<Icon icon="material-symbols:folder" />
						{localCategories.length} 个分类
					</span>
					<span class="stat-item">
						<Icon icon="material-symbols:article" />
						{totalPosts} 篇文章
					</span>
				</div>
			</div>
		</div>

		<!-- Category Grid -->
		<div class="categories-grid">
			{#each sortedCategories as category (category.id)}
				{@const isEditing = editingId === category.id}
				{@const draft = isEditing && editDraft ? editDraft : category}
				<div
					class="category-card card-base"
					class:editing={isEditing}
				>
					<!-- Card Header -->
					<div class="card-header">
						<div
							class="category-icon"
							style="background-color: {getIconColor(draft.color)}20; color: {getIconColor(draft.color)}"
						>
							<Icon
								icon={draft.icon || "material-symbols:folder"}
							/>
						</div>
						<div class="category-info">
							{#if isEditing}
								<input
									type="text"
									class="edit-input edit-name"
									bind:value={editDraft.name}
									placeholder="分类名称"
								/>
							{:else}
								<h3 class="category-name">{draft.name}</h3>
							{/if}
							{#if isEditing}
								<input
									type="text"
									class="edit-input edit-desc"
									bind:value={editDraft.description}
									placeholder="分类描述"
								/>
							{:else}
								<p class="category-description">
									{draft.description}
								</p>
							{/if}
						</div>
						<div
							class="post-count"
							style="color: {getIconColor(draft.color)}"
						>
							{draft.postCount}
						</div>
					</div>

					<!-- Toggles -->
					<div class="card-toggles">
						<label class="toggle-row">
							<span class="toggle-label">
								<Icon icon="material-symbols:home" />
								主页显示
							</span>
							<button
								class="toggle-switch"
								class:active={draft.showInHome}
							onclick={() => isEditing && editDraft ? (editDraft.showInHome = !editDraft.showInHome) : toggleField(category, "showInHome")}
								type="button"
							>
								<span class="toggle-knob"></span>
							</button>
						</label>
						<label class="toggle-row">
							<span class="toggle-label">
								<Icon icon="material-symbols:menu" />
								导航栏
							</span>
							<button
								class="toggle-switch"
								class:active={draft.showInNavbar}
							onclick={() => isEditing && editDraft ? (editDraft.showInNavbar = !editDraft.showInNavbar) : toggleField(category, "showInNavbar")}
								type="button"
							>
								<span class="toggle-knob"></span>
							</button>
						</label>
						<label class="toggle-row">
							<span class="toggle-label">
								<Icon icon="material-symbols:sync" />
								公开同步
							</span>
							<button
								class="toggle-switch"
								class:active={draft.syncToPublic}
							onclick={() => isEditing && editDraft ? (editDraft.syncToPublic = !editDraft.syncToPublic) : toggleField(category, "syncToPublic")}
								type="button"
							>
								<span class="toggle-knob"></span>
							</button>
						</label>
						<label class="toggle-row">
							<span class="toggle-label">
								<Icon icon="material-symbols:lock" />
								加密
							</span>
							<button
								class="toggle-switch"
								class:active={draft.encrypted}
							onclick={() => isEditing && editDraft ? (editDraft.encrypted = !editDraft.encrypted) : toggleField(category, "encrypted")}
								type="button"
							>
								<span class="toggle-knob"></span>
							</button>
						</label>
					</div>

					<!-- Edit fields -->
					{#if isEditing && editDraft}
						<div class="edit-fields">
							<div class="field-row">
								<label class="field-label">图标</label>
								<input
									type="text"
									class="edit-input"
									bind:value={editDraft.icon}
									placeholder="material-symbols:folder"
								/>
							</div>
							<div class="field-row">
								<label class="field-label">颜色</label>
								<div class="color-field">
									<input
										type="color"
										class="color-picker"
										bind:value={editDraft.color}
									/>
									<span class="color-hex"
										>{editDraft.color}</span
									>
								</div>
							</div>
							<div class="field-row">
								<label class="field-label">排序</label>
								<input
									type="number"
									class="edit-input edit-narrow"
									bind:value={editDraft.order}
									min="0"
								/>
							</div>
							<div class="field-row">
								<label class="field-label">自定义链接</label>
								<input
									type="text"
									class="edit-input"
									bind:value={editDraft.customLink}
									placeholder="/custom/path/"
								/>
							</div>
						</div>
					{/if}

					<!-- Actions -->
					<div class="card-actions">
						{#if isEditing}
							<button
								class="action-btn save-btn"
								onclick={saveCategory}
								disabled={isProcessing}
							>
								<Icon icon="material-symbols:save" />
								<span>保存</span>
							</button>
							<button
								class="action-btn cancel-btn"
								onclick={cancelEditing}
							>
								<Icon icon="material-symbols:close" />
								<span>取消</span>
							</button>
						{:else}
							<button
								class="action-btn edit-btn"
								onclick={() => startEditing(category)}
							>
								<Icon icon="material-symbols:edit" />
								<span>编辑</span>
							</button>
							<a
								href={category.customLink ||
									`/categories/${encodeURIComponent(category.name)}/`}
								class="action-btn view-btn"
							>
								<Icon icon="material-symbols:visibility" />
								<span>查看</span>
							</a>
							{#if deleteConfirmId === category.id}
								<button
									class="action-btn danger-btn"
									onclick={() => deleteCategory(category.id)}
									disabled={isProcessing}
								>
									<Icon icon="material-symbols:check" />
									<span>确认删除</span>
								</button>
								<button
									class="action-btn cancel-btn"
									onclick={() => (deleteConfirmId = null)}
								>
									<Icon icon="material-symbols:close" />
								</button>
							{:else}
								<button
									class="action-btn danger-btn"
									onclick={() =>
										(deleteConfirmId = category.id)}
								>
									<Icon icon="material-symbols:delete" />
								</button>
							{/if}
						{/if}
						<span class="order-badge" title="排序权重">
							#{category.order}
						</span>
					</div>
				</div>
			{/each}
		</div>

		<!-- Create new category -->
		{#if isCreating}
			<div class="create-form card-base">
				<h3 class="create-title">
					<Icon icon="material-symbols:add-circle" />
					创建新分类
				</h3>
				<div class="edit-fields">
					<div class="field-row">
						<label class="field-label">名称 *</label>
						<input
							type="text"
							class="edit-input"
							bind:value={newCategoryDraft.name}
							placeholder="分类名称"
						/>
					</div>
					<div class="field-row">
						<label class="field-label">Slug</label>
						<input
							type="text"
							class="edit-input"
							bind:value={newCategoryDraft.slug}
							placeholder="自动从名称生成"
						/>
					</div>
					<div class="field-row">
						<label class="field-label">描述</label>
						<input
							type="text"
							class="edit-input"
							bind:value={newCategoryDraft.description}
							placeholder="分类描述"
						/>
					</div>
					<div class="field-row">
						<label class="field-label">图标</label>
						<input
							type="text"
							class="edit-input"
							bind:value={newCategoryDraft.icon}
							placeholder="material-symbols:folder"
						/>
					</div>
					<div class="field-row">
						<label class="field-label">颜色</label>
						<div class="color-field">
							<input
								type="color"
								class="color-picker"
								bind:value={newCategoryDraft.color}
							/>
							<span class="color-hex"
								>{newCategoryDraft.color}</span
							>
						</div>
					</div>
					<div class="field-row">
						<label class="field-label">排序</label>
						<input
							type="number"
							class="edit-input edit-narrow"
							bind:value={newCategoryDraft.order}
							min="0"
						/>
					</div>
				</div>
				<div class="card-toggles">
					<label class="toggle-row">
						<span class="toggle-label">
							<Icon icon="material-symbols:home" />
							主页显示
						</span>
						<button
							class="toggle-switch"
							class:active={newCategoryDraft.showInHome}
							onclick={() =>
								(newCategoryDraft.showInHome =
									!newCategoryDraft.showInHome)}
							type="button"
						>
							<span class="toggle-knob"></span>
						</button>
					</label>
					<label class="toggle-row">
						<span class="toggle-label">
							<Icon icon="material-symbols:menu" />
							导航栏
						</span>
						<button
							class="toggle-switch"
							class:active={newCategoryDraft.showInNavbar}
							onclick={() =>
								(newCategoryDraft.showInNavbar =
									!newCategoryDraft.showInNavbar)}
							type="button"
						>
							<span class="toggle-knob"></span>
						</button>
					</label>
					<label class="toggle-row">
						<span class="toggle-label">
							<Icon icon="material-symbols:sync" />
							公开同步
						</span>
						<button
							class="toggle-switch"
							class:active={newCategoryDraft.syncToPublic}
							onclick={() =>
								(newCategoryDraft.syncToPublic =
									!newCategoryDraft.syncToPublic)}
							type="button"
						>
							<span class="toggle-knob"></span>
						</button>
					</label>
					<label class="toggle-row">
						<span class="toggle-label">
							<Icon icon="material-symbols:lock" />
							加密
						</span>
						<button
							class="toggle-switch"
							class:active={newCategoryDraft.encrypted}
							onclick={() =>
								(newCategoryDraft.encrypted =
									!newCategoryDraft.encrypted)}
							type="button"
						>
							<span class="toggle-knob"></span>
						</button>
					</label>
				</div>
				<div class="create-actions">
					<button
						class="action-btn save-btn"
						onclick={createCategory}
						disabled={isProcessing}
					>
						<Icon icon="material-symbols:add" />
						<span>创建</span>
					</button>
					<button class="action-btn cancel-btn" onclick={cancelCreating}>
						<Icon icon="material-symbols:close" />
						<span>取消</span>
					</button>
				</div>
			</div>
		{:else}
			<div class="add-category card-base">
				<button class="add-btn" onclick={startCreating}>
					<Icon icon="material-symbols:add-circle" />
					<span>添加新分类</span>
				</button>
			</div>
		{/if}
</div>

<style>
	/* ─── Manager ─── */
	.category-manager {
		max-width: 1200px;
		margin: 0 auto;
		position: relative;
	}

	/* ─── Toast ─── */
	.toast {
		position: fixed;
		top: 1.5rem;
		right: 1.5rem;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.75rem 1.25rem;
		border-radius: 8px;
		font-weight: 500;
		font-size: 0.875rem;
		z-index: 1000;
		animation: slideIn 0.3s ease;
	}

	.toast-success {
		background: rgba(34, 197, 94, 0.15);
		border: 1px solid rgba(34, 197, 94, 0.4);
		color: #22c55e;
	}

	.toast-error {
		background: rgba(239, 68, 68, 0.15);
		border: 1px solid rgba(239, 68, 68, 0.4);
		color: #ef4444;
	}

	@keyframes slideIn {
		from {
			opacity: 0;
			transform: translateX(1rem);
		}
		to {
			opacity: 1;
			transform: translateX(0);
		}
	}

	/* ─── Header ─── */
	.manager-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 1.5rem;
		margin-bottom: 1.5rem;
		flex-wrap: wrap;
		gap: 1rem;
	}

	.header-content {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.header-title {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 1.5rem;
		font-weight: 600;
		color: var(--text-color);
		margin: 0;
	}

	.header-title :global(svg) {
		font-size: 1.75rem;
		color: var(--primary);
	}

	.header-stats {
		display: flex;
		gap: 1rem;
		color: var(--text-secondary);
		font-size: 0.875rem;
	}

	.stat-item {
		display: flex;
		align-items: center;
		gap: 0.25rem;
	}

	/* ─── Grid ─── */
	.categories-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
		gap: 1rem;
		margin-bottom: 1.5rem;
	}

	/* ─── Card ─── */
	.category-card {
		padding: 1.25rem;
		display: flex;
		flex-direction: column;
		gap: 0.875rem;
		transition: all 0.2s ease;
	}

	.category-card:hover {
		transform: translateY(-2px);
		box-shadow: var(--shadow-lg);
	}

	.category-card.editing {
		border: 2px solid var(--primary);
		box-shadow: 0 0 0 3px color-mix(in srgb, var(--primary) 15%, transparent);
	}

	.card-header {
		display: flex;
		align-items: flex-start;
		gap: 1rem;
	}

	.category-icon {
		width: 48px;
		height: 48px;
		border-radius: 12px;
		display: flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
	}

	.category-icon :global(svg) {
		font-size: 1.5rem;
	}

	.category-info {
		flex: 1;
		min-width: 0;
	}

	.category-name {
		font-size: 1.125rem;
		font-weight: 600;
		color: var(--text-color);
		margin: 0 0 0.25rem 0;
	}

	.category-description {
		font-size: 0.875rem;
		color: var(--text-secondary);
		margin: 0;
		line-height: 1.4;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}

	.post-count {
		font-size: 1.5rem;
		font-weight: 700;
		flex-shrink: 0;
	}

	/* ─── Toggles ─── */
	.card-toggles {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.5rem;
	}

	.toggle-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.375rem 0.5rem;
		border-radius: 6px;
		background: var(--page-bg);
		cursor: pointer;
	}

	.toggle-label {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.75rem;
		color: var(--text-secondary);
	}

	.toggle-label :global(svg) {
		font-size: 0.875rem;
	}

	.toggle-switch {
		position: relative;
		width: 36px;
		height: 20px;
		background: var(--line-divider);
		border: none;
		border-radius: 10px;
		cursor: pointer;
		transition: background 0.2s;
		flex-shrink: 0;
		padding: 0;
	}

	.toggle-switch.active {
		background: var(--primary);
	}

	.toggle-knob {
		position: absolute;
		top: 2px;
		left: 2px;
		width: 16px;
		height: 16px;
		background: white;
		border-radius: 50%;
		transition: transform 0.2s;
	}

	.toggle-switch.active .toggle-knob {
		transform: translateX(16px);
	}

	/* ─── Edit fields ─── */
	.edit-fields {
		display: flex;
		flex-direction: column;
		gap: 0.625rem;
		padding-top: 0.5rem;
	}

	.field-row {
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}

	.field-label {
		flex-shrink: 0;
		width: 5rem;
		font-size: 0.8rem;
		color: var(--text-secondary);
		text-align: right;
	}

	.edit-input {
		flex: 1;
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--line-divider);
		border-radius: 6px;
		background: var(--page-bg);
		color: var(--text-color);
		font-size: 0.875rem;
		transition: border-color 0.2s;
	}

	.edit-input:focus {
		outline: none;
		border-color: var(--primary);
	}

	.edit-name {
		font-size: 1rem;
		font-weight: 600;
	}

	.edit-desc {
		font-size: 0.8rem;
	}

	.edit-narrow {
		max-width: 80px;
	}

	.color-field {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex: 1;
	}

	.color-picker {
		width: 36px;
		height: 36px;
		padding: 0;
		border: 2px solid var(--line-divider);
		border-radius: 6px;
		cursor: pointer;
		background: none;
	}

	.color-hex {
		font-size: 0.8rem;
		font-family: monospace;
		color: var(--text-secondary);
	}

	/* ─── Actions ─── */
	.card-actions {
		display: flex;
		gap: 0.5rem;
		border-top: 1px solid var(--line-divider);
		padding-top: 0.875rem;
		align-items: center;
	}

	.action-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.375rem;
		padding: 0.5rem 0.75rem;
		border-radius: 6px;
		text-decoration: none;
		font-size: 0.8rem;
		font-weight: 500;
		border: 1px solid var(--line-divider);
		background: var(--page-bg);
		color: var(--text-color);
		cursor: pointer;
		transition: all 0.2s;
	}

	.action-btn:hover:not(:disabled) {
		transform: translateY(-1px);
	}

	.edit-btn:hover {
		background: var(--primary);
		border-color: var(--primary);
		color: white;
	}

	.view-btn:hover {
		background: var(--text-color);
		border-color: var(--text-color);
		color: var(--page-bg);
	}

	.save-btn {
		background: var(--primary);
		border-color: var(--primary);
		color: white;
	}

	.save-btn:hover:not(:disabled) {
		opacity: 0.9;
	}

	.cancel-btn:hover {
		background: var(--hover-bg);
	}

	.danger-btn {
		background: rgba(239, 68, 68, 0.1);
		border-color: rgba(239, 68, 68, 0.3);
		color: #ef4444;
	}

	.danger-btn:hover:not(:disabled) {
		background: rgba(239, 68, 68, 0.2);
		border-color: #ef4444;
	}

	.action-btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.order-badge {
		margin-left: auto;
		font-size: 0.75rem;
		color: var(--text-secondary);
		background: var(--page-bg);
		padding: 0.25rem 0.5rem;
		border-radius: 4px;
	}

	/* ─── Create form ─── */
	.create-form {
		padding: 1.5rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.create-title {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 1.125rem;
		font-weight: 600;
		color: var(--text-color);
		margin: 0;
	}

	.create-title :global(svg) {
		color: var(--primary);
	}

	.create-actions {
		display: flex;
		gap: 0.5rem;
		padding-top: 0.5rem;
	}

	/* ─── Add button ─── */
	.add-category {
		padding: 1.5rem;
		text-align: center;
	}

	.add-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.75rem 1.5rem;
		background: var(--page-bg);
		color: var(--primary);
		border: 2px dashed var(--line-divider);
		border-radius: 8px;
		font-weight: 500;
		cursor: pointer;
		transition: all 0.2s;
	}

	.add-btn:hover {
		border-color: var(--primary);
	}

	.add-btn :global(svg) {
		font-size: 1.25rem;
	}

	/* ─── Responsive ─── */
	@media (max-width: 640px) {
		.manager-header {
			flex-direction: column;
			align-items: flex-start;
		}

		.header-actions {
			width: 100%;
			justify-content: flex-end;
		}

		.categories-grid {
			grid-template-columns: 1fr;
		}

		.card-toggles {
			grid-template-columns: 1fr;
		}
	}
</style>
