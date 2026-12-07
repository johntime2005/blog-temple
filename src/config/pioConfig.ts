import type { Live2DWidgetConfig, SpineModelConfig } from "../types/config";

// Spine 看板娘配置
export const spineModelConfig: SpineModelConfig = {
	// Spine 看板娘开关
	enable: true,

	// Spine模型配置
	model: {
		// Spine模型文件路径
		path: "/pio/models/spine/firefly/1310.json",
		// 模型缩放比例
		scale: 1.0,
		// X轴偏移
		x: 0,
		// Y轴偏移
		y: 0,
	},

	// 位置配置
	position: {
		// 显示位置 bottom-left，bottom-right，top-left，top-right，注意：在右下角可能会挡住返回顶部按钮
		corner: "bottom-left",
		// 距离边缘0px
		offsetX: 0,
		// 距离下边缘0px
		offsetY: 0,
	},

	// 尺寸配置
	// 宽高比要和下面的 viewport 一致，否则角色会被压扁或留出空白
	size: {
		// 容器宽度
		width: 230,
		// 容器高度
		height: 272,
	},

	// 取景范围（骨骼坐标），只框住身体。模型的包围盒包含离身体很远的表情特效，
	// 不设置时角色只占画面的一小块
	viewport: { x: -900, y: -320, width: 1640, height: 1940 },

	// 交互配置
	interactive: {
		// 交互功能开关
		enabled: true,
		// 点击时随机播放的动画列表
		clickAnimations: [
			"emoji_0",
			"emoji_1",
			"emoji_2",
			"emoji_3",
			"emoji_4",
			"emoji_5",
		],
		// 点击时随机显示的文字消息
		clickMessages: [
			"你好呀！我是流萤~",
			"今天也要加油哦！✨",
			"想要一起去看星空吗？🌟",
			"记得要好好休息呢~",
			"有什么想对我说的吗？💫",
			"让我们一起探索未知的世界吧！🚀",
			"每一颗星星都有自己的故事~⭐",
			"希望能带给你温暖和快乐！💖",
		],
		// 文字显示时间（毫秒）
		messageDisplayTime: 3000,
		// 待机动画列表。表情由台词和 AI 回复的情绪驱动，这里只留 idle
		idleAnimations: ["idle"],
		// 待机动画切换间隔（毫秒）
		idleInterval: 8000,
	},

	// 情绪 → 动画。台词和 AI 回复都会带一个情绪，看板娘随之换表情；
	// label 是「表情」菜单里显示的名字
	emotions: [
		{ emotion: "idle", animation: "idle", label: "待机" },
		{ emotion: "happy", animation: "emoji_3", label: "开心" },
		{ emotion: "delighted", animation: "emoji_2", label: "超开心" },
		{ emotion: "excited", animation: "emoji_1", label: "星星眼" },
		{ emotion: "surprised", animation: "emoji_0", label: "吃惊" },
		{ emotion: "playful", animation: "emoji_5", label: "偷笑" },
		{ emotion: "sad", animation: "emoji_4", label: "低落" },
	],

	// 头顶的对话气泡，轮播下面的台词。开启 AI 后，文章页会先让 AI 就这篇文章说一句
	speech: {
		enable: true,
		interval: 15000,
		lines: [
			{ text: "你好呀，我是流萤。今天想看点什么？", emotion: "happy" },
			{ text: "夜里的萤火虫，是在为迷路的人照亮回家的路。", emotion: "idle" },
			{ text: "读累了就抬头看看星星吧，我陪你。", emotion: "happy" },
			{
				text: "这里的每一篇文章，都是一段被认真记下的时光。",
				emotion: "excited",
			},
			{ text: "如果梦醒得太快，就把喜欢的东西写下来吧。", emotion: "playful" },
			{ text: "生命短暂也没关系，至少要像萤火一样亮过。", emotion: "excited" },
			{ text: "有点困了……不过还想再陪你看一会儿。", emotion: "sad" },
			{ text: "点我旁边的「聊天」，可以和我说说话哦。", emotion: "delighted" },
			{ text: "代码写不出来的时候，先去喝口水吧。", emotion: "playful" },
			{ text: "欸？你已经看了好久了，记得休息眼睛呀。", emotion: "surprised" },
		],
	},

	// AI 聊天：后端是 functions/api/kanban/chat.ts，用 Cloudflare Workers AI。
	// 需要 wrangler.toml 里的 AI 绑定，没有绑定时接口返回 503，气泡只轮播台词
	chat: {
		enable: true,
		endpoint: "/api/kanban/chat",
		articleComment: true,
		name: "流萤",
		greeting: "你好，我是流萤。想聊聊这里的文章，还是随便说说话？",
		thinking: "让我想想……",
		errors: {
			rateLimited: "聊得有点快啦，歇一会儿再来找我吧。",
			unavailable: "我现在有点走神，聊天暂时用不了……",
			network: "信号好像断了，过一会儿再试试吧。",
		},
	},

	// 响应式配置
	responsive: {
		// 在移动端和平板隐藏：看板娘放大后会挡住窄屏的正文
		hideOnMobile: true,
		// 宽度小于等于这个值时隐藏
		mobileBreakpoint: 1023,
	},

	// 层级
	zIndex: 1000,

	// 透明度
	opacity: 1.0,
};

// Live2D 看板娘配置 (使用 l2d-widget 库，文档：https://l2d-widget.hacxy.cn)
export const live2dWidgetConfig: Live2DWidgetConfig = {
	// Live2D 看板娘开关
	enable: false,
	// 模型配置，支持单个模型或数组（多模型切换）
	model: [
		{
			// Live2D模型本地文件路径
			path: "/pio/models/live2d/snow_miku/model.json",
			// 动作声音音量 范围0~1，默认 0（静音）
			volume: 0,
			// 模型缩放比例
			scale: 1,
			// X轴偏移，范围 -2~2，正值向右
			x: 0,
			// Y轴偏移，范围 -2~2，正值向上
			y: 0,
		},
		{
			// 外部直连模型
			path: "https://model.hacxy.cn/cat-black/model.json",
			volume: 0,
			scale: 1,
			x: 0,
			y: 0,
		},
	],
	// 显示位置：bottom-left 或 bottom-right
	position: "bottom-left",
	// 画布尺寸（px）
	size: { width: 200, height: 200 },
	// 主题色，用于菜单、状态条等 UI 元素的背景色，默认 'rgba(96,165,250,0.9)'
	primaryColor: "var(--l2d-msg-bg)",
	// 入场/退场动画时长（ms）
	transitionDuration: 1500,
	// 入场/退场动画类型
	transitionType: "slide",
	// 菜单配置
	menus: {
		// 完全替换默认菜单项
		items: [
			{
				icon: "mdi:home",
				label: "返回主页",
				action: "home",
			},
			{
				icon: "mdi:arrow-up",
				label: "返回顶部",
				action: "scrollToTop",
			},
			{
				icon: "mdi:bed",
				label: "休眠",
				action: "sleep",
			},
			{
				icon: "mdi:swap-horizontal",
				label: "切换模型",
				action: "switchModel",
			},
			{
				icon: "mdi:github",
				label: "GitHub",
				action: "github",
			},
		],
		// 菜单对齐方式
		align: "right",
	},
	// 提示气泡配置
	tips: {
		// 气泡开关
		enable: true,
		// 初始欢迎消息
		welcomeMessage: ["你好呀！", "欢迎来到我的世界！"],
		// 循环提示内容
		messages: [
			"有什么需要帮助的吗？",
			"今天天气真不错呢！",
			"要不要一起玩游戏？",
			"记得按时休息哦！",
		],
		// 文字显示时间（ms）
		duration: 3000,
		// 提示气泡切换间隔（ms）
		interval: 6000,
		// 位置偏移量（px），基于默认位置（模型正上方居中）进行微调
		offset: {
			x: 0, // 正值右移，负值左移
			y: 0, // 正值下移，负值上移
		},
	},
	// 响应式配置
	responsive: {
		// 在移动端隐藏
		hideOnMobile: true,
		// 移动端断点
		mobileBreakpoint: 768,
	},
};
