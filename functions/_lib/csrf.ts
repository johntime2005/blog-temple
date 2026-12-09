/**
 * 写操作的 CSRF 防护（/api/admin/* 中间件和 /api/share/create 使用）
 *
 * 登录 cookie 是 SameSite=Lax：同站（例如别的 *.johntime.top 子域）页面发出的「简单请求」
 * ——表单、text/plain，不需要 CORS 预检——也会带上它。所以：
 *
 * 1. Content-Type 的媒体类型必须正好是 application/json。这样跨源请求必须先预检，
 *    而本站的预检响应不允许携带凭证，浏览器不会发出真正的请求。
 *    要比较的是媒体类型本身，不能用 includes：text/plain;application/json 的媒体类型是
 *    text/plain，浏览器照样不预检。
 * 2. 浏览器会带 Sec-Fetch-Site：不是 same-origin（或用户直接发起的 none）就拒绝。
 *    脚本、curl 等非浏览器客户端不带这个头，不受影响；后台页面和接口同源（主站、国内镜像都是）。
 */

/** 不安全的跨站写请求返回拒绝原因和状态码，安全的返回 null */
export function crossSiteWriteRejection(
	request: Request,
): { status: number; message: string } | null {
	const method = request.method.toUpperCase();
	if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;

	const essence = (request.headers.get("Content-Type") || "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	if (essence !== "application/json") {
		return { status: 415, message: "只接受 Content-Type: application/json 的请求" };
	}

	const site = request.headers.get("Sec-Fetch-Site");
	if (site && site !== "same-origin" && site !== "none") {
		return { status: 403, message: "拒绝来自其他站点的请求" };
	}
	return null;
}
