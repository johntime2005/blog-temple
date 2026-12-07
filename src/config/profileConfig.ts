import type { ProfileConfig } from "../types/config";

export const profileConfig: ProfileConfig = {
	// 头像取自 Wallpaper Engine 动态壁纸里 20 秒的流萤动画（壁纸作者：夜莺 Night，
	// bilibili / 抖音 / YouTube 同名），按壁纸原本的构图合成背景和雪花，
	// 首尾做了交叉淡化，可以无缝循环。
	// 首屏先显示第一帧（avatar-poster.webp，约 30 KB），页面加载完再在后台换成视频，
	// 见 src/components/widget/Profile.astro
	avatar: "/assets/images/avatar-poster.webp",
	avatarAnimated: [
		// AV1，约 1.5 MB：Chrome、Edge、Firefox 用这个
		{
			src: "/assets/images/avatar.webm",
			type: 'video/webm; codecs="av01.0.04M.08"',
		},
		// H.264，约 1.7 MB：Safari 等不支持 AV1 的浏览器用这个
		{ src: "/assets/images/avatar.mp4", type: "video/mp4" },
	],
	name: "johntime",
	bio: "热爱技术，喜欢折腾，记录生活。",
	links: [
		{
			name: "GitHub",
			icon: "fa6-brands:github",
			url: "https://github.com/johntime2005",
		},
		{
			name: "Bilibili",
			icon: "fa6-brands:bilibili",
			url: "https://space.bilibili.com/456736081",
		},
	],
};
