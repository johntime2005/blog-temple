<script lang="ts">
interface Tab {
	id: string;
	name: string;
	count?: number;
}

interface Props {
	tabs: Tab[];
	activeTab: string;
	onTabChange: (tabId: string) => void;
}

const { tabs, activeTab, onTabChange }: Props = $props();

function handleHashChange() {
	const hash = window.location.hash.replace(/^#/, "");
	if (hash) {
		try {
			const decoded = decodeURIComponent(hash);
			if (tabs.some((t) => t.id === decoded)) {
				onTabChange(decoded);
			}
		} catch {}
	}
}

// 挂载时所在页面的路径，用来判断点击时是不是正在换页离开
let mountedPath = "";

$effect(() => {
	mountedPath = window.location.pathname;
	window.addEventListener("hashchange", handleHashChange);
	return () => window.removeEventListener("hashchange", handleHashChange);
});

function clickTab(tabId: string) {
	onTabChange(tabId);
	// 正在换页离开本页（地址栏已经指向目标页，旧内容还没被换下）时不改历史记录，
	// 否则改写的是目标页的那条记录
	if (mountedPath && window.location.pathname !== mountedPath) return;
	const nextHash = `#${encodeURIComponent(tabId)}`;
	if (window.location.hash !== nextHash) {
		// 保留 Swup 写在当前历史记录上的 state，只更新地址（照 Swup 自己更新记录的方式）。
		// state 被清成 null 的记录，离开本页后再后退回来时会被 Swup 跳过，地址栏变了页面却不变
		const url = `${window.location.pathname}${window.location.search}${nextHash}`;
		window.history.replaceState(
			{
				...(window.history.state ?? {}),
				url,
				random: Math.random(),
				source: "swup",
			},
			"",
			nextHash,
		);
	}
}
</script>

<div class="border-b border-(--line-divider) mb-3">
  <div class="overflow-x-auto" data-tab-scroll-container>
    <nav class="flex min-w-max space-x-8" aria-label="Tabs">
      {#each tabs as tab}
        <button
          class="whitespace-nowrap py-4 px-1 border-b-2 font-medium text-sm transition-colors duration-200 {tab.id === activeTab
            ? 'border-(--primary) text-(--primary)'
            : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 dark:text-gray-400 dark:hover:text-gray-300'}"
          onclick={() => clickTab(tab.id)}
          type="button"
        >
          {tab.name}
          {#if tab.count !== undefined}
            <span class="ml-2 bg-(--btn-regular-bg) text-(--btn-content) py-0.5 px-2 rounded-full text-xs">
              {tab.count}
            </span>
          {/if}
        </button>
      {/each}
    </nav>
  </div>
</div>
