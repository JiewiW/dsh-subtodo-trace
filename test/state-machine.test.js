import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";
import {
	API,
	PERIODIC_REMINDER_TEXT,
	PERIODIC_REMINDER_TEXT_L2,
	PERIODIC_REMINDER_TEXT_L3
} from "../lib/constants.js";

function makeCtx(ledgerRoot, settingsRoot) {
	const listeners = new Map();
	const tools = new Map();
	const routes = new Map();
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
		inject() {}
	};
	return { ctx, listeners, tools, routes };
}

function tempRoots() {
	return {
		ledgerRoot: mkdtempSync(join(tmpdir(), "subtodo-sm-")),
		settingsRoot: mkdtempSync(join(tmpdir(), "subtodo-sm-settings-"))
	};
}

function cleanup(roots) {
	rmSync(roots.ledgerRoot, { recursive: true, force: true });
	rmSync(roots.settingsRoot, { recursive: true, force: true });
}

/** 从 pre-step 返回的 decision.messages 里取提醒正文（跳过承诺消息）。 */
function reminderTextOf(decision) {
	const texts = [];
	for (const msg of decision.messages ?? []) {
		const content = msg?.content;
		const raw = Array.isArray(content)
			? content.map((c) => c?.text ?? "").join("")
			: String(content ?? "");
		if (raw.includes("打点提醒") || raw.includes("强制打点")) texts.push(raw);
	}
	return texts.join("\n");
}

test("状态机：连续忽略提醒依次升 L1→L2→L3（档位按忽略次数，不按间隔倍数）", async () => {
	const roots = tempRoots();
	try {
		const { ctx, listeners } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const preStep = listeners.get("agent/pre-step")[0];
		const session = { id: "sm-grade", append() {} };
		const decision = { kind: "enter", messages: [] };
		// 默认 interval=10；一路不打点，step 10/20/30 到期。
		const call = (step) => preStep({ agent: { session }, turn: 1, step }, async () => decision);

		// 前 9 步静默。
		for (let s = 1; s < 10; s += 1) {
			assert.equal(reminderTextOf(await call(s)), "", `step ${s} 不应提醒`);
		}
		assert.match(reminderTextOf(await call(10)), new RegExp(PERIODIC_REMINDER_TEXT.slice(0, 8)));
		assert.doesNotMatch(reminderTextOf(await call(10)), /加强|强制/);

		// step 11..19 静默。
		for (let s = 11; s < 20; s += 1) {
			assert.equal(reminderTextOf(await call(s)), "", `step ${s} 不应提醒`);
		}
		const l2 = reminderTextOf(await call(20));
		assert.match(l2, new RegExp(PERIODIC_REMINDER_TEXT_L2.slice(0, 8)), "第二次到期应为 L2 加强提醒");

		for (let s = 21; s < 30; s += 1) {
			assert.equal(reminderTextOf(await call(s)), "", `step ${s} 不应提醒`);
		}
		const l3 = reminderTextOf(await call(30));
		assert.match(l3, new RegExp(PERIODIC_REMINDER_TEXT_L3.slice(0, 8)), "第三次到期应为 L3 强制提醒");
	} finally {
		cleanup(roots);
	}
});

test("状态机：打点成功后不连发提醒（lastReminder=null 基线 bug 回归）", async () => {
	const roots = tempRoots();
	try {
		const { ctx, listeners, tools } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const preStep = listeners.get("agent/pre-step")[0];
		const session = { id: "sm-reset", append() {} };
		const decision = { kind: "enter", messages: [] };
		const call = (step, turn = 1) => preStep({ agent: { session }, turn, step }, async () => decision);

		// step 10 首次提醒（L1）。
		for (let s = 1; s < 10; s += 1) await call(s);
		assert.ok(reminderTextOf(await call(10)), "step 10 应提醒");
		// step 11 在旧 bug 下会因 lastReminder=null 被当成新 turn 而连发。
		assert.equal(reminderTextOf(await call(11)), "", "step 11 不应提醒（基线不应被重置）");

		// step 12 打点；先喂 session/event 让 exec 能拿到 turn/step（真实宿主必发）。
		await ctx.emit("session/event", session, {
			type: "step/start", seq: 12, data: { turn: 1, step: 12 }
		});
		const tool = tools.get("subtodo_mark");
		await tool.execute({ label: "补记", next: "继续" }, { agent: { session } });
		assert.equal(reminderTextOf(await call(13)), "", "打点后 step 13 不应提醒");
		assert.equal(reminderTextOf(await call(14)), "", "打点后 step 14 不应提醒");
		// 距打点(step 12)满 10 步后，step 22 才应重新提醒，且从 L1 起步。
		for (let s = 15; s < 22; s += 1) await call(s);
		const again = reminderTextOf(await call(22));
		assert.ok(again, "打点满 interval 后 step 22 应重新提醒");
		assert.doesNotMatch(again, /加强|强制/, "打点后档位应重置，从 L1 开始");
	} finally {
		cleanup(roots);
	}
});

test("状态机：跨 turn 档位归零，新 turn 从 L1 起步", async () => {
	const roots = tempRoots();
	try {
		const { ctx, listeners } = makeCtx(roots.ledgerRoot, roots.settingsRoot);
		apply(ctx, roots);
		const preStep = listeners.get("agent/pre-step")[0];
		const session = { id: "sm-turn", append() {} };
		const decision = { kind: "enter", messages: [] };
		const call = (turn, step) => preStep({ agent: { session }, turn, step }, async () => decision);

		// turn1：一路不打点到 step 20（L2），然后停在 20。
		for (let s = 1; s < 20; s += 1) await call(1, s);
		assert.match(reminderTextOf(await call(1, 20)), /加强/);

		// turn2：step 从 1 重数，首次到期应为 L1（不是继承 turn1 的 L2）。
		for (let s = 1; s < 10; s += 1) await call(2, s);
		const firstTurn2 = reminderTextOf(await call(2, 10));
		assert.ok(firstTurn2, "turn2 step 10 应提醒");
		assert.doesNotMatch(firstTurn2, /加强|强制/, "新 turn 档位应归零，从 L1 起步");
	} finally {
		cleanup(roots);
	}
});
