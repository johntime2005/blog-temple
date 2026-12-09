/**
 * 受保护正文的密钥派生消息：正文密钥 = hmacSha256(主密钥, 消息)。
 *
 * 三类受保护内容用三种消息，彼此不会相同（域分离）：
 * - kv-password 文章（encrypted + encryptionId，凭 KV 中的文章密码解锁）：
 *   kvPostKeyMessage(encryptionId, entry.id)，一个以 "[" 开头的 JSON 数组；
 * - login 文章（只有站长能看）：entry.id 本身。构建时禁止 entry.id 以 "[" 开头，
 *   所以它不可能与上一类的消息相同；
 * - 私密文章清单："system:private-manifest"。
 *
 * 为什么要把 encryptionId 编进消息：/api/verify-password 只核对 encryptionId 对应的密码，
 * 文章 id 由客户端随意填写。如果密钥只由 entry.id 派生，知道任意一篇文章的密码，
 * 就能换到所有受保护文章乃至私密清单的密钥。绑定 encryptionId 之后，一个密码只能换到
 * encryptionId 相同的文章（例如同一加密分类下没有单独设置密码的文章）的密钥。
 * JSON 编码是单射的，不同的 (encryptionId, entry.id) 不会得到相同的消息。
 *
 * 构建端 src/pages/posts/[...slug].astro、functions/api/verify-password.ts（密码解锁）
 * 和 functions/api/auth/key.ts（站长登录、分享口令）必须用同一个函数派生，否则解不开。
 * 修改消息格式会让已发布的密文和读者本地缓存的密钥全部失效：要换版本号（kv-post/v2）并重新构建。
 *
 * 注意：换版本号只换掉 kv-password 文章的密钥。login 文章和私密清单的密钥（entry.id、
 * "system:private-manifest"）不变，2026-12 修复之前通过旧的 /api/verify-password 拿到的这些密钥
 * 仍然有效；要让它们全部作废，只能更换主密钥（设置新的 SITE_SECRET，Build 和 Runtime 都要勾选）。
 *
 * 本文件是纯函数，不依赖其他模块，也不使用路径别名：构建代码和 Pages Functions 都直接引用它。
 */
export function kvPostKeyMessage(
	encryptionId: string,
	entryId: string,
): string {
	return JSON.stringify(["kv-post/v1", encryptionId, entryId]);
}
