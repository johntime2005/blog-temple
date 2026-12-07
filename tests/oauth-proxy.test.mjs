import assert from "node:assert/strict";
import { test } from "node:test";
import { verifySignedState } from "../functions/_lib/session.ts";
import { onRequestGet as currentUser } from "../functions/api/auth/current-user.ts";
import { onRequestGet as callback } from "../functions/auth/callback.ts";
import { onRequestGet as alias } from "../functions/auth/index.ts";
import { onRequestGet as login } from "../functions/auth/login.ts";

const blog = "https://blog.johntime.top";
const mirror = "https://blog-cn.johntime.top";
const origin = "https://blog-4qk.pages.dev";
const env = {
	GITHUB_CLIENT_ID: "test-client",
	GITHUB_CLIENT_SECRET: "test-secret",
};

function request(host, path, headers) {
	return new Request(`${host}${path}`, { headers });
}

async function authorize(req, bindings = env) {
	const response = await login({ request: req, env: bindings });
	assert.equal(response.status, 302);
	const location = new URL(response.headers.get("Location"));
	assert.equal(location.origin, "https://github.com");
	const state = location.searchParams.get("state");
	const payload = await verifySignedState(env.GITHUB_CLIENT_SECRET, state);
	assert.equal(payload.valid, true);
	return { response, location, state, payload: payload.data };
}

test("reverse-proxied login returns to the public host, never the Pages origin", async () => {
	const { response, location, state, payload } = await authorize(
		request(origin, "/auth/login/?redirect=%2Fposts%2Fexample%2F"),
	);
	assert.equal(
		location.searchParams.get("redirect_uri"),
		`${blog}/auth/callback/`,
	);
	assert.deepEqual(payload, { o: blog, r: "/posts/example/" });
	assert.equal(response.headers.get("Cache-Control"), "no-store");
	const cookie = response.headers
		.getSetCookie()
		.find((s) => s.startsWith("oauth_state="));
	assert.ok(cookie?.startsWith(`oauth_state=${state};`));
	assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
	assert.doesNotMatch(cookie, /\bDomain=/i);
});

test("/auth alias retains the browser's host and skips caching", async () => {
	const response = await alias({
		request: request(origin, "/auth/?redirect=%2Fposts%2Fexample%2F"),
	});
	assert.equal(response.status, 302);
	assert.equal(
		response.headers.get("Location"),
		"/auth/login/?redirect=%2Fposts%2Fexample%2F",
	);
	assert.equal(response.headers.get("Cache-Control"), "no-store");
});

test("primary and approved mirror retain their return targets", async () => {
	for (const host of [blog, mirror]) {
		const { location, payload } = await authorize(
			request(host, "/auth/login/"),
		);
		assert.equal(
			location.searchParams.get("redirect_uri"),
			`${blog}/auth/callback/`,
		);
		assert.equal(payload.o, host);
	}
	const { payload } = await authorize(
		request(origin, `/auth/login/?from=${encodeURIComponent(mirror)}`),
	);
	assert.equal(payload.o, mirror);
});

test("unapproved forwarded hosts and return origins do not steer OAuth", async () => {
	const { location, payload } = await authorize(
		request(origin, "/auth/login/?from=https%3A%2F%2Funapproved.invalid", {
			"X-Forwarded-Host": "unapproved.invalid",
		}),
	);
	assert.equal(
		location.searchParams.get("redirect_uri"),
		`${blog}/auth/callback/`,
	);
	assert.equal(payload.o, blog);
});

test("explicit OAuth binding still overrides the deployment default", async () => {
	const configured = "https://example.test/auth/callback/";
	const { location, payload } = await authorize(
		request(origin, "/auth/login/"),
		{
			...env,
			GITHUB_REDIRECT_URI: configured,
		},
	);
	assert.equal(location.searchParams.get("redirect_uri"), configured);
	assert.equal(payload.o, "https://example.test");
});

test("proxy callback issues a public-host session that current-user accepts", async (t) => {
	const store = new Map();
	const bindings = {
		...env,
		GITHUB_OWNER_USERNAME: "test-owner",
		POST_ENCRYPTION: {
			get: async (key) => store.get(key) ?? null,
			put: async (key, value) => {
				store.set(key, value);
			},
		},
	};
	const github = t.mock.method(globalThis, "fetch", async (url, options) => {
		switch (url) {
			case "https://github.com/login/oauth/access_token":
				assert.equal(JSON.parse(options.body).code, "test-code");
				return Response.json({ access_token: "test-provider-token" });
			case "https://api.github.com/user":
				return Response.json({ login: "test-reader" });
			default:
				assert.fail(`Unexpected OAuth provider request: ${url}`);
		}
	});
	const { response, state } = await authorize(
		request(origin, "/auth/login/?redirect=%2Fposts%2Fexample%2F"),
		bindings,
	);
	const initialCookie = response.headers
		.getSetCookie()
		.find((s) => s.startsWith("oauth_state="))
		?.split(";")[0];
	assert.ok(initialCookie);
	const result = await callback({
		request: request(
			origin,
			`/auth/callback/?code=test-code&state=${encodeURIComponent(state)}`,
			{ Cookie: initialCookie },
		),
		env: bindings,
	});
	assert.equal(result.status, 200);
	assert.equal(result.headers.get("Cache-Control"), "no-store");
	assert.equal(github.mock.callCount(), 2);
	const html = await result.text();
	assert.ok(html.includes(`${blog}/posts/example/`));
	assert.ok(!html.includes(origin));
	assert.ok(!html.includes("test-provider-token"));
	const session = result.headers
		.getSetCookie()
		.find((s) => s.startsWith("blog_session="));
	assert.ok(session);
	assert.match(session, /HttpOnly; Secure; SameSite=Lax/);
	assert.doesNotMatch(session, /\bDomain=/i);
	const me = await currentUser({
		request: request(origin, "/api/auth/current-user", {
			Cookie: session.split(";")[0],
		}),
		env: bindings,
	});
	assert.equal(me.headers.get("Cache-Control"), "no-store");
	assert.deepEqual(await me.json(), {
		authenticated: true,
		user: { username: "test-reader", role: "user", provider: "session" },
	});
});
