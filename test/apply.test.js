import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";
import {
	API,
	TOOL_INTRO_CONTEXT,
	PERIODIC_REMINDER_TEXT,
	PERIODIC_REMINDER_TEXT_L2,
	PERIODIC_REMINDER_TEXT_L3,
	DEFAULT_SETTINGS
} from "../lib/constants.js";

/** 构造一个记录注册的 mock cordis ctx；ledgerRoot/settingsRoot 由测试注入临时目录。 */
function makeCtx(ledgerRoot, settingsRoot) {
	const listeners = new Map();
	const tools = new Map();
	const routes = new Map();
	const contexts = new Map();
	const restrictCalls = [];
	const releaseFlags = [];
	// 模拟 agent 级 tools 服务：restrict 返回一个 disposer，并记录调用参数。
	const agentTools = {
		restrict(spec) {
			restrictCalls.push(spec);
			const flag = { released: false };
			releaseFlags.push(flag);
			return () => { flag.released = true; };
		}
	};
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
	const state = {
		ctx, listeners, tools, routes, contexts, restrictCalls, releaseFlags, agentTools,
		root: ledgerRoot, settingsRoot,
		// 构造一个带 agent.ctx.get('tools') 的 payload.agent，供强制打点走真实 restrict 路径。
		agent(session) {
			return { session, ctx: { get: (name) => (name === "tools" ? agentTools : undefined) } };
		}
	};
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
		const { ctx, tools, routes, agent } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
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
			{ agent: agent(session) }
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
		const { ctx, tools, listeners, agent } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const session = { id: "promise-session", append() {} };
		const a = agent(session);
		const tool = tools.get("subtodo_mark");
		await tool.execute({ label: "A", next: "承诺 X" }, { agent: a });
		await settle();

		const preStep = listeners.get("agent/pre-step")[0];
		const baseDecision = { kind: "enter", messages: [] };
		const payload = { agent: a, step: 1 };

		const first = await preStep(payload, async () => baseDecision);
		assert.equal(first.messages.length, 1, "第一次应注入承诺");
		assert.match(JSON.stringify(first.messages[0].content), /承诺 X/);
		assert.equal(first.messages[0].source?.form, "latest", "承诺注入须声明 form=latest（dsh-proactive-compaction 规范）");

		const second = await preStep(payload, async () => baseDecision);
		assert.equal(second.messages.length, 0, "第二次不应再注入（用后即删）");
	} finally {
		cleanup(roots);
	}
});

test("apply: 三级提醒随未打点步数升级（L1→L2→L3），默认间隔 10", async () => {
	const roots = tempRoots();
	try {
		assert.equal(DEFAULT_SETTINGS.reminderEveryNSteps, 10, "默认间隔应为 10");
		const { ctx, listeners, agent } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const preStep = listeners.get("agent/pre-step")[0];
		const session = { id: "periodic-session", append() {} };
		const a = agent(session);
		const decision = { kind: "enter", messages: [] };
		const call = (step, turn = 1) => preStep({ agent: a, turn, step }, async () => decision);

		// 默认间隔 10：step 1..9 不触发，step 10 触发 L1。
		for (let s = 1; s <= 9; s += 1) {
			assert.equal((await call(s)).messages.length, 0, `step ${s} 不应提醒`);
		}
		const at10 = await call(10);
		assert.equal(at10.messages.length, 1, "step 10 应提醒一次");
		assert.equal(at10.messages[0].source?.form, "all", "周期提醒须声明 form=all（dsh-proactive-compaction 规范）");
		assert.match(JSON.stringify(at10.messages[0].content), /步骤轨迹 · 打点提醒】/, "L1 用建议语气");
		assert.ok(JSON.stringify(at10.messages[0].content).includes(PERIODIC_REMINDER_TEXT.slice(0, 8)));

		for (let s = 11; s <= 19; s += 1) {
			assert.equal((await call(s)).messages.length, 0, `step ${s} 不应提醒`);
		}
		const at20 = await call(20);
		assert.equal(at20.messages.length, 1, "step 20 应提醒一次");
		assert.match(JSON.stringify(at20.messages[0].content), /加强/, "2 倍间隔用 L2 加强语气");

		for (let s = 21; s <= 29; s += 1) {
			assert.equal((await call(s)).messages.length, 0, `step ${s} 不应提醒`);
		}
		const at30 = await call(30);
		assert.equal(at30.messages.length, 1, "step 30 应提醒一次");
		assert.match(JSON.stringify(at30.messages[0].content), /强制打点/, "3 倍间隔用 L3 强制语气");
	} finally {
		cleanup(roots);
	}
});

test("apply: 3 倍间隔注入 L3 强指令（纯提示层，零工具收窄），打点成功后归零", async () => {
	const roots = tempRoots();
	try {
		const { ctx, listeners, tools, agent, restrictCalls } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const preStep = listeners.get("agent/pre-step")[0];
		const session = { id: "force-session", append() {} };
		const a = agent(session);
		const decision = { kind: "enter", messages: [] };
		const call = (step, turn = 1) => preStep({ agent: a, turn, step }, async () => decision);
		const reminderOf = (d) => (d.messages ?? []).flatMap((m) => (m.content ?? []).map((b) => b.text ?? "")).join("\n");

		for (let s = 1; s <= 29; s += 1) await call(s);
		const at30 = await call(30);
		assert.match(reminderOf(at30), /强制打点/, "step 30（3 倍间隔）应注入 L3 强指令");

		// 0.7.0 核心：全程不调用 tools.restrict —— 工具集永不收窄。
		assert.equal(restrictCalls.length, 0, "0.7.0 绝不调用 tools.restrict（缓存/死锁 bug 的根治）");

		// 打点成功 → 记一条打点，ignoredCount 归零（下一 interval 重新从 L1 起步）。
		const tool = tools.get("subtodo_mark");
		await tool.execute({ label: "强制打点测试", next: "恢复常规工作" }, { agent: a });
		assert.equal(restrictCalls.length, 0, "打点也不会触发任何工具收窄");
	} finally {
		cleanup(roots);
	}
});

test("apply: 新 turn 重置强制档位，L3 不带进新 turn（回归：user stop 不发 idle）", async () => {
	const roots = tempRoots();
	try {
		const { ctx, listeners, agent, restrictCalls } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const preStep = listeners.get("agent/pre-step")[0];
		const session = { id: "cross-turn-force", append() {} };
		const a = agent(session);
		const decision = { kind: "enter", messages: [] };
		const call = (turn, step) => preStep({ agent: a, turn, step }, async () => decision);
		const reminderOf = (d) => (d.messages ?? []).flatMap((m) => (m.content ?? []).map((b) => b.text ?? "")).join("\n");

		// turn1 连续忽略到 step30 → L3 强指令。
		let turn1L3 = "";
		for (let s = 1; s <= 30; s += 1) {
			const d = await call(1, s);
			if (s === 30) turn1L3 = reminderOf(d);
		}
		assert.match(turn1L3, /强制打点/, "turn1 step30 应为 L3");

		// 新 turn 首步（step 1）：turn 变化 → ignoredCount 归零，不把 L3 带进新 turn。
		await call(2, 1);
		// 新 turn 第一次到期提醒（step10）应回退到 L1，而非继承 L3。
		const at10 = await call(2, 10);
		assert.doesNotMatch(reminderOf(at10), /强制打点/, "新 turn 的首次提醒不应是 L3");
		assert.match(reminderOf(at10), /打点提醒/, "新 turn 从普通提醒重起步");
		assert.equal(restrictCalls.length, 0, "全程无工具收窄");
	} finally {
		cleanup(roots);
	}
});

test("apply: 跨 turn 后按新 turn 的 step 重新计步（回归：turn2 起停注入）", async () => {
	const roots = tempRoots();
	try {
		const { ctx, listeners, agent } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const preStep = listeners.get("agent/pre-step")[0];
		const session = { id: "cross-turn-session", append() {} };
		const a = agent(session);
		const decision = { kind: "enter", messages: [] };
		const call = (turn, step) => preStep({ agent: a, turn, step }, async () => decision);

		// turn1：跑到 step 40，按间隔 10 在 step 10/20/30/40 各提醒一次。
		let remindersTurn1 = 0;
		for (let s = 1; s <= 40; s += 1) {
			if ((await call(1, s)).messages.length > 0) remindersTurn1 += 1;
		}
		assert.equal(remindersTurn1, 4, "turn1 step 10/20/30/40 应各提醒一次");

		// turn2：step 从 1 重数。旧实现基线停在 40，会让后续 turn 静默。
		for (let s = 1; s <= 9; s += 1) {
			assert.equal((await call(2, s)).messages.length, 0, `turn2 step ${s} 不应提醒`);
		}
		assert.equal((await call(2, 10)).messages.length, 1, "turn2 step 10 应重新提醒（关键回归点）");

		// turn3：再次重置。
		assert.equal((await call(3, 1)).messages.length, 0, "turn3 step 1 不应提醒");
		assert.equal((await call(3, 10)).messages.length, 1, "turn3 step 10 应提醒");
	} finally {
		cleanup(roots);
	}
});

test("apply: 设置路由 GET/POST 生效并持久化（含强制开关）", async () => {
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
		assert.equal(body.settings.enableForceMark, true, "强制打点默认开启");
		assert.ok(body.schema && body.schema.reminderEveryNSteps);
		assert.ok(body.schema && body.schema.enableForceMark);

		// 用可读流模拟 POST body。
		const payload = JSON.stringify({ settings: { enableToolIntro: false, reminderEveryNSteps: 5, enableForceMark: false } });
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
		assert.equal(post.settings.enableForceMark, false);
		assert.equal(post.saved, true);
	} finally {
		cleanup(roots);
	}
});
