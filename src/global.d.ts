declare global {
	interface HTMLElementTagNameMap {
		"table-of-contents": HTMLElement & {
			init?: () => void;
		};
	}

	interface Window {
		swup: any;
		spineModelInitialized?: boolean;
		floatingTOCListenersInitialized?: boolean;
		/** 以下标记防止 Swup 换页重跑脚本时重复注册监听 */
		__fireflyTocAutoCloseBound?: boolean;
		__fireflyTypewriterBound?: boolean;
		__fireflyNavPanelsBound?: boolean;
		__fireflyPostListLayoutBound?: boolean;
		__fireflyFontManagerInit?: boolean;
		__fireflyCoverImageBound?: boolean;
		__fireflyRssCopyHooked?: boolean;
		__fireflyDropdownKeyboardBound?: boolean;
		__fireflyMobileDropdownBound?: boolean;
		__fireflyResponsivePaginationInit?: boolean;
		/** /api/config/announcement 的响应，整页加载时只请求一次 */
		__fireflyAnnouncementOverride?: Promise<{
			source?: string;
			data?: {
				title?: string;
				content?: string;
				link?: {
					enable?: boolean;
					url?: string;
					text?: string;
					external?: boolean;
				};
			};
		} | null>;
		spinePlayerInstance?: any;
		initSemifullScrollDetection?: () => void;
		semifullScrollHandler?: () => void;
		iconifyLoaded?: boolean;
		pagefind: {
			search: (query: string) => Promise<{
				results: Array<{
					data: () => Promise<SearchResult>;
				}>;
			}>;
		};
		__fireflyMusic?: {
			init: () => Promise<void>;
			getState: () => {
				playlist: Array<{
					name: string;
					artist: string;
					url: string;
					pic: string;
					lrc?: string;
				}>;
				currentIndex: number;
				track: {
					name: string;
					artist: string;
					url: string;
					pic: string;
					lrc?: string;
				} | null;
				isPlaying: boolean;
				playMode: number;
				volume: number;
				isMuted: boolean;
				currentTime: number;
				duration: number;
				progress: number;
				currentTimeStr: string;
				durationStr: string;
				lyrics: Array<{ time: number; text: string }>;
				currentLrcIndex: number;
				initialized: boolean;
				error: string | null;
				config: Record<string, unknown>;
			};
			togglePlay: () => void;
			playNext: () => void;
			playPrev: () => void;
			cyclePlayMode: () => void;
			setVolume: (val: number) => void;
			toggleMute: () => void;
			seek: (percent: number) => void;
			seekToTime: (time: number) => void;
			playTrackByIndex: (index: number) => void;
			loadTrack: (index: number, autoPlay: boolean) => void;
		};
	}

	interface MediaQueryList {
		addListener(listener: (e: MediaQueryListEvent) => void): void;
		removeListener(listener: (e: MediaQueryListEvent) => void): void;
	}
}

interface SearchResult {
	url: string;
	meta: {
		title: string;
	};
	excerpt: string;
	content?: string;
	word_count?: number;
	filters?: Record<string, unknown>;
	anchors?: Array<{
		element: string;
		id: string;
		text: string;
		location: number;
	}>;
	weighted_locations?: Array<{
		weight: number;
		balanced_score: number;
		location: number;
	}>;
	locations?: number[];
	raw_content?: string;
	raw_url?: string;
	sub_results?: SearchResult[];
}

export type { SearchResult };
