import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";
import { API, TOOL_INTRO_CONTEXT, PERIODIC_REMINDER_TEXT } from "../lib/constants.js";

/** 构造一个记录注册的 mock cordis ctx；ledgerRoot/settingsRoot 由测试注入临时目录。 */
function makeCtx(ledgerRoot, settingsRoot) {
	const listeners = new Map();
	const tools = new Map();
	const routes = new Map();
	const contexts = new Map();
	const ctx = {
		webServer: { register(def) { routes.set(def.path, def); } },
		tools: { register(def) { tools.set(def.name, def); } },
		on(event, handler) {
			if (!listeners.has(event)) listeners.set(event, []);
			listeners.get(event).push(handler);
		},
		async emit(event, ...args) {
			for (const handler of listeners.get(event) ?? []) await handler(...args);
		},
		// 模拟 cordis ctx.inject：把 systemPrompt 服务交给回调，收集注册的 context 段。
		inject(names, callback) {
			if (!names.includes("systemPrompt")) return;
			callback({
				effect(fn) { fn(); },
				systemPrompt: {
					context(def) { contexts.set(def.name, def); }
				}
			});
		}
	};
	const state = { ctx, listeners, tools, routes, contexts, root: ledgerRoot, settingsRoot };
	return state;
}

function makeRes() {
	return {
		statusCode: null,
		body: null,
		writeHead(status) { this.statusCode = status; },
		end(payload) { this.body = payload; }
	};
}

function settle() {
	return new Promise((resolve) => setTimeout(resolve, 60));
}

function tempRoots() {
	return {
		ledgerRoot: mkdtempSync(join(tmpdir(), "subtodo-apply-")),
		settingsRoot: mkdtempSync(join(tmpdir(), "subtodo-settings-"))
	};
}

function cleanup(roots) {
	rmSync(roots.ledgerRoot, { recursive: true, force: true });
	rmSync(roots.settingsRoot, { recursive: true, force: true });
}

test("apply: 注册工具、三路由与开头工具说明 context 段", async () => {
	const roots = tempRoots();
	try {
		const { ctx, tools, routes, contexts } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		assert.ok(tools.has("subtodo_mark"), "工具应注册");
		assert.ok(routes.has(API.TRACE), "trace 路由应注册");
		assert.ok(routes.has(API.TRACE_SESSIONS), "sessions 路由应注册");
		assert.ok(routes.has(API.SETTINGS), "settings 路由应注册");
		const intro = contexts.get("dsh:subtodo-trace-tool-intro");
		assert.ok(intro, "开头工具说明 context 应注册");
		assert.equal(intro.text(), TOOL_INTRO_CONTEXT);
		assert.equal(intro.interpolate, false);
	} finally {
		cleanup(roots);
	}
});

test("apply: session/event 落机械事实，subtodo_mark 落打点，路由可读", async () => {
	const roots = tempRoots();
	try {
		const { ctx, tools, routes } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const session = { id: "smoke-session", append() {} };

		await ctx.emit("session/event", session, {
			type: "tool/call",
			seq: 1,
			data: { turn: 1, step: 1, name: "read", callId: "c1", arguments: { path: "D:/dsh/a.js" } }
		});
		await ctx.emit("session/event", session, {
			type: "tool/result",
			seq: 2,
			data: { turn: 1, step: 1, callId: "c1", message: [{ type: "text", text: "ok" }] }
		});

		const tool = tools.get("subtodo_mark");
		const result = await tool.execute(
			{ label: "读完代码", next: "改客户端" },
			{ agent: { session } }
		);
		assert.equal(result.marked, true);
		assert.equal(result.step, 1);
		await settle();

		const route = routes.get(API.TRACE);
		const req = { method: "GET", url: `${API.TRACE}?sessionId=smoke-session` };
		const res = makeRes();
		await route.handler(req, res);
		assert.equal(res.statusCode, 200);
		const body = JSON.parse(res.body);
		assert.equal(body.ok, true);
		assert.equal(body.markCount, 1);
		assert.equal(body.currentPromise, "改客户端");
		assert.ok(body.stats.factCount >= 2, "机械事实应落账");
		assert.equal(body.groups.at(-1).label, "读完代码");
	} finally {
		cleanup(roots);
	}
});

test("apply: pre-step 注入 next 承诺一次后即删", async () => {
	const roots = tempRoots();
	try {
		const { ctx, tools, listeners } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const session = { id: "promise-session", append() {} };
		const tool = tools.get("subtodo_mark");
		await tool.execute({ label: "A", next: "承诺 X" }, { agent: { session } });
		await settle();

		const preStep = listeners.get("agent/pre-step")[0];
		const baseDecision = { kind: "enter", messages: [] };
		const payload = { agent: { session }, step: 1 };

		const first = await preStep(payload, async () => baseDecision);
		assert.equal(first.messages.length, 1, "第一次应注入承诺");
		assert.match(JSON.stringify(first.messages[0].content), /承诺 X/);

		const second = await preStep(payload, async () => baseDecision);
		assert.equal(second.messages.length, 0, "第二次不应再注入（用后即删）");
	} finally {
		cleanup(roots);
	}
});

test("apply: 周期性提醒按间隔触发，且文本恒定", async () => {
	const roots = tempRoots();
	try {
		const { ctx, listeners } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const preStep = listeners.get("agent/pre-step")[0];
		const session = { id: "periodic-session", append() {} };
		const decision = { kind: "enter", messages: [] };
		const call = (step, turn = 1) => preStep({ agent: { session }, turn, step }, async () => decision);

		// 默认间隔 8：step=1..7 不触发，step=8 触发一次，step=9..15 不触发，step=16 再触发。
		for (let s = 1; s <= 7; s += 1) {
			assert.equal((await call(s)).messages.length, 0, `step ${s} 不应提醒`);
		}
		const at8 = await call(8);
		assert.equal(at8.messages.length, 1, "step 8 应提醒一次");
		assert.match(JSON.stringify(at8.messages[0].content), /步骤轨迹 · 打点提醒/);
		assert.match(JSON.stringify(at8.messages[0].content), new RegExp(PERIODIC_REMINDER_TEXT.slice(0, 6)));
		for (let s = 9; s <= 15; s += 1) {
			assert.equal((await call(s)).messages.length, 0, `step ${s} 不应提醒`);
		}
		assert.equal((await call(16)).messages.length, 1, "step 16 应再提醒一次");
	} finally {
		cleanup(roots);
	}
});

test("apply: 跨 turn 后按新 turn 的 step 重新计步（回归：turn2 起停注入）", async () => {
	const roots = tempRoots();
	try {
		const { ctx, listeners } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const preStep = listeners.get("agent/pre-step")[0];
		const session = { id: "cross-turn-session", append() {} };
		const decision = { kind: "enter", messages: [] };
		const call = (turn, step) => preStep({ agent: { session }, turn, step }, async () => decision);

		// turn1：跑到 step 40，按间隔 8 多次提醒，基线被推到 40。
		let remindersTurn1 = 0;
		for (let s = 1; s <= 40; s += 1) {
			if ((await call(1, s)).messages.length > 0) remindersTurn1 += 1;
		}
		assert.equal(remindersTurn1, 5, "turn1 step 8/16/24/32/40 应各提醒一次");

		// turn2：step 从 1 重数。旧实现基线停在 40，step 1..8 恒 <40+8 全部静默。
		for (let s = 1; s <= 7; s += 1) {
			assert.equal((await call(2, s)).messages.length, 0, `turn2 step ${s} 不应提醒`);
		}
		assert.equal((await call(2, 8)).messages.length, 1, "turn2 step 8 应重新提醒（关键回归点）");
		for (let s = 9; s <= 15; s += 1) {
			assert.equal((await call(2, s)).messages.length, 0, `turn2 step ${s} 不应提醒`);
		}
		assert.equal((await call(2, 16)).messages.length, 1, "turn2 step 16 应再提醒一次");

		// turn3：再次重置，step 1 不触发、step 8 触发。
		assert.equal((await call(3, 1)).messages.length, 0, "turn3 step 1 不应提醒");
		assert.equal((await call(3, 8)).messages.length, 1, "turn3 step 8 应提醒");
	} finally {
		cleanup(roots);
	}
});

test("apply: 设置路由 GET/POST 生效并持久化", async () => {
	const roots = tempRoots();
	try {
		const { ctx, routes } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const route = routes.get(API.SETTINGS);

		const getRes = makeRes();
		await route.handler({ method: "GET", url: API.SETTINGS }, getRes);
		assert.equal(getRes.statusCode, 200);
		const body = JSON.parse(getRes.body);
		assert.equal(body.ok, true);
		assert.equal(body.settings.enablePeriodicReminder, true);
		assert.ok(body.schema && body.schema.reminderEveryNSteps);

		// 用可读流模拟 POST body。
		const payload = JSON.stringify({ settings: { enableToolIntro: false, reminderEveryNSteps: 5 } });
		const req = {
			method: "POST",
			url: API.SETTINGS,
			on(event, fn) {
				if (event === "data") setTimeout(() => fn(payload), 0);
				if (event === "end") setTimeout(fn, 5);
			}
		};
		const postRes = makeRes();
		await route.handler(req, postRes);
		assert.equal(postRes.statusCode, 200);
		const post = JSON.parse(postRes.body);
		assert.equal(post.settings.enableToolIntro, false);
		assert.equal(post.settings.reminderEveryNSteps, 5);
		assert.equal(post.saved, true);
	} finally {
		cleanup(roots);
	}
});
