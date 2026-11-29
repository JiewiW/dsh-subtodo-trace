import test from "node:test";
import assert from "node:assert/strict";
import { buildTrace, buildSessionsView } from "../lib/groups.js";
import { RECORD_TYPE, FACT_KIND, TOOL_CATEGORY } from "../lib/constants.js";

function fact(turn, step, kind, overrides = {}) {
	return {
		type: RECORD_TYPE.FACT,
		kind,
		turn,
		step,
		seq: turn * 100 + step,
		ts: `2026-01-01T00:00:${String(step).padStart(2, "0")}Z`,
		summary: `事实@${step}`,
		...overrides
	};
}

function mark(turn, step, label, next) {
	return {
		type: RECORD_TYPE.MARK,
		id: `m_${step}`,
		turn,
		step,
		ts: `2026-01-01T00:01:${String(step).padStart(2, "0")}Z`,
		label,
		next
	};
}

test("buildTrace: 每张卡是摘要，不再下发逐条 facts 明细", () => {
	const records = [
		fact(1, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" }),
		fact(1, 2, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "grep" }),
		mark(1, 3, "读完代码", "改客户端")
	];
	const trace = buildTrace(records);
	assert.equal(trace.groups.length, 1);
	const card = trace.groups[0];
	assert.equal(card.source, "mark");
	assert.equal(card.label, "读完代码");
	assert.equal(card.next, "改客户端");
	assert.equal(card.stepText, "Step 1-2", "中间步骤折叠成 Step 范围占位");
	assert.equal(card.facts, undefined, "不再下发 facts 明细");
	assert.ok(typeof card.label === "string" && card.label.length > 0);
});

test("buildTrace: mark 结算上一段，打点后的事实另起新段（不再被吞）", () => {
	const records = [
		fact(1, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" }),
		mark(1, 2, "审计完成", "去改代码"),
		fact(1, 3, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.WRITE, tool: "edit" }),
		fact(1, 4, FACT_KIND.TOOL_RESULT, { ok: true })
	];
	const trace = buildTrace(records);
	assert.equal(trace.groups.length, 2);
	assert.equal(trace.groups[0].source, "mark");
	assert.equal(trace.groups[0].label, "审计完成");
	assert.equal(trace.groups[0].stepText, "Step 1", "mark 只结算它之前的事实");
	assert.equal(trace.groups[1].source, "mechanical", "打点后的事实进入新的机械段");
	assert.equal(trace.groups[1].stepText, "Step 3-4");
});

test("buildTrace: 机械段只给 Step 占位，不伪造语义摘要", () => {
	const records = [
		fact(1, 1, FACT_KIND.ASSISTANT, { summary: "我先查一下上次的记录，再对比本机现状" }),
		fact(1, 2, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" })
	];
	const trace = buildTrace(records);
	assert.equal(trace.groups.length, 1);
	const card = trace.groups[0];
	assert.equal(card.source, "mechanical");
	assert.equal(card.label, "Step 1-2", "未打点段只有 Step 范围占位");
	assert.equal(card.summary, undefined, "不再下发语义摘要字段");
});

test("buildTrace: 工具类别切换不再切段", () => {
	const records = [
		fact(1, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" }),
		fact(1, 3, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.WRITE, tool: "edit" }),
		fact(1, 8, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.VERIFY, tool: "bash" })
	];
	const trace = buildTrace(records);
	assert.equal(trace.groups.length, 1, "read→write→verify 属于同一段");
	assert.equal(trace.groups[0].label, "Step 1-8");
});

test("buildTrace: 只有 turn/end 边界切段，每段都是 Step 占位", () => {
	const records = [
		fact(1, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" }),
		fact(1, 2, FACT_KIND.TURN_END),
		fact(2, 3, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" })
	];
	const trace = buildTrace(records);
	assert.equal(trace.groups.length, 2, "turn 边界切成两段");
	assert.ok(trace.groups.every((g) => /^Step \d/.test(g.label)), "每段都是 Step 占位");
});

test("buildTrace: turn-end 归入上一回合，跨 turn 段不被统计成 turnFrom-turnTo", () => {
	// 复现侧栏「turn 1-2」误显示：turn2 的 mark 结算的那段里混进了 turn1 的 turn-end。
	const records = [
		fact(1, 20, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" }),
		mark(1, 21, "turn1 收尾", "进入 turn2"),
		fact(1, 22, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "grep" }),
		fact(1, 23, FACT_KIND.TURN_END), // turn=1 的边界信号
		fact(2, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.VERIFY, tool: "bash" }),
		fact(2, 2, FACT_KIND.ASSISTANT),
		mark(2, 3, "三处修改完成", "收尾")
	];
	const trace = buildTrace(records);
	const last = trace.groups.at(-1);
	assert.equal(last.source, "mark");
	assert.equal(last.turnFrom, 2, "turn2 的卡 turnFrom 应为 2，不能被 turn1 的 turn-end 拉成 1");
	assert.equal(last.turnTo, 2, "turn2 的卡 turnTo 应为 2");
	assert.ok(trace.groups.every((g) => g.turnFrom == null || g.turnFrom === g.turnTo),
		"任何卡都不应再出现 turnFrom≠turnTo 的跨 turn 段");
});

test("buildTrace: 内核漏发 turn/end 时仍按 facts 的 turn 变化切段", () => {
	// 复现真实账本：turn3 没有 turn-end 记录，turn3/turn4 的 facts 相邻。
	const records = [
		mark(2, 30, "turn2 收尾", "进 turn3"),
		fact(3, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.VERIFY, tool: "bash" }),
		fact(3, 2, FACT_KIND.ASSISTANT),
		// 注意：此处没有 turn=3 的 turn-end（内核漏发）
		fact(4, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.WRITE, tool: "edit" }),
		fact(4, 2, FACT_KIND.ASSISTANT),
		mark(4, 3, "版本更新完成", "发版")
	];
	const trace = buildTrace(records);
	const last = trace.groups.at(-1);
	assert.equal(last.source, "mark");
	assert.equal(last.turnFrom, 4, "turn4 的卡 turnFrom 应为 4，不能被 turn3 facts 拉成 3");
	assert.equal(last.turnTo, 4, "turn4 的卡 turnTo 应为 4");
	assert.ok(trace.groups.every((g) => g.turnFrom == null || g.turnFrom === g.turnTo),
		"任何卡都不应出现 turnFrom≠turnTo 的跨 turn 段");
});

test("buildTrace: 当前承诺取最后一个 mark 的 next", () => {
	const records = [
		mark(1, 1, "A", "next-A"),
		mark(2, 3, "B", "next-B"),
		fact(2, 4, FACT_KIND.ASSISTANT)
	];
	const trace = buildTrace(records);
	assert.equal(trace.currentPromise, "next-B");
	assert.equal(trace.markCount, 2);
});

test("buildTrace: 空账本返回空骨架", () => {
	const trace = buildTrace([]);
	assert.deepEqual(trace.groups, []);
	assert.equal(trace.currentPromise, "");
	assert.equal(trace.stats.factCount, 0);
});

test("buildSessionsView: 每会话统计打点数", () => {
	const store = {
		read(sid) {
			return sid === "s1"
				? [mark(1, 1, "A", "n"), fact(1, 2, FACT_KIND.ASSISTANT), mark(1, 3, "B", "n2")]
				: [fact(1, 1, FACT_KIND.ASSISTANT)];
		}
	};
	const view = buildSessionsView([
		{ sessionId: "s1", updatedAt: 200 },
		{ sessionId: "s2", updatedAt: 100 }
	], store);
	assert.equal(view[0].markCount, 2);
	assert.equal(view[1].markCount, 0);
});
