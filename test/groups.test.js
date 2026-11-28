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

test("buildTrace: 无打点时按机械事实弱分组，永不空白", () => {
	const records = [
		fact(1, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" }),
		fact(1, 2, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "grep" }),
		fact(1, 5, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.WRITE, tool: "edit" }),
		fact(1, 6, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.WRITE, tool: "edit" })
	];
	const trace = buildTrace(records);
	assert.ok(trace.groups.length >= 2, "read→write 切换应产生至少两个弱组");
	assert.equal(trace.markCount, 0);
	assert.equal(trace.stats.factCount, 4);
	for (const group of trace.groups) {
		assert.equal(group.source, "mechanical");
		assert.ok(group.factCount > 0, "不应出现空组");
	}
});

test("buildTrace: mark 开启强分组，label/next 权威", () => {
	const records = [
		fact(1, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" }),
		mark(1, 2, "读完两半代码", "改客户端逻辑"),
		fact(1, 3, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.WRITE, tool: "edit" }),
		fact(1, 4, FACT_KIND.TOOL_RESULT, { ok: true })
	];
	const trace = buildTrace(records);
	assert.equal(trace.groups.length, 2);
	assert.equal(trace.groups[0].source, "mechanical");
	assert.equal(trace.groups[1].source, "mark");
	assert.equal(trace.groups[1].label, "读完两半代码");
	assert.equal(trace.groups[1].next, "改客户端逻辑");
	assert.equal(trace.groups[1].factCount, 2);
	assert.equal(trace.currentPromise, "改客户端逻辑");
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

test("buildTrace: turn/end 触发新的弱组，不产生空组", () => {
	const records = [
		fact(1, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" }),
		fact(1, 2, FACT_KIND.TURN_END),
		fact(2, 1, FACT_KIND.TOOL_CALL, { category: TOOL_CATEGORY.READ, tool: "read" })
	];
	const trace = buildTrace(records);
	assert.ok(trace.groups.length >= 2);
	assert.ok(trace.groups.every((g) => g.factCount > 0));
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
