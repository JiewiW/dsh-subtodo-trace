import test from "node:test";
import assert from "node:assert/strict";
import { contentToText, clip, categorizeTool, argsToSummary, eventToFacts } from "../lib/facts.js";
import { FACT_KIND, RECORD_TYPE, TOOL_CATEGORY } from "../lib/constants.js";

test("contentToText 只取 text 块，跳过 reasoning", () => {
	assert.equal(contentToText([{ type: "reasoning", text: "内部思考" }, { type: "text", text: "正式结论" }]), "正式结论");
	assert.equal(contentToText("纯字符串"), "纯字符串");
	assert.equal(contentToText([{ type: "image", url: "x" }]), "");
});

test("clip 归一化空白并按上限截断", () => {
	assert.equal(clip("  a   b \n c ", 50), "a b c");
	assert.equal(clip("abcdef", 4), "abc…");
});

test("categorizeTool 按机械信号分类", () => {
	assert.equal(categorizeTool("read_file"), TOOL_CATEGORY.READ);
	assert.equal(categorizeTool("grep"), TOOL_CATEGORY.READ);
	assert.equal(categorizeTool("apply_patch"), TOOL_CATEGORY.WRITE);
	assert.equal(categorizeTool("bash"), TOOL_CATEGORY.VERIFY);
	assert.equal(categorizeTool("subagent"), TOOL_CATEGORY.OTHER);
});

test("argsToSummary 优先取路径字段", () => {
	assert.equal(argsToSummary({ path: "D:/dsh/a.js", content: "很长的内容" }), "D:/dsh/a.js");
	assert.equal(argsToSummary(null), "");
});

test("eventToFacts: tool/call 产出带类别的事实", () => {
	const facts = eventToFacts("s1", {
		type: "tool/call",
		seq: 10,
		data: { turn: 2, step: 5, name: "read", callId: "c1", arguments: { path: "D:/dsh/a.js" } }
	});
	assert.equal(facts.length, 1);
	assert.equal(facts[0].type, RECORD_TYPE.FACT);
	assert.equal(facts[0].kind, FACT_KIND.TOOL_CALL);
	assert.equal(facts[0].category, TOOL_CATEGORY.READ);
	assert.match(facts[0].summary, /D:\/dsh\/a\.js/);
	assert.equal(facts[0].seq, 10);
});

test("eventToFacts: tool/result 成功与失败都标注", () => {
	const ok = eventToFacts("s1", {
		type: "tool/result",
		seq: 11,
		data: { turn: 2, step: 5, message: [{ type: "text", text: "file content" }] }
	});
	assert.equal(ok[0].ok, true);
	assert.match(ok[0].summary, /完成/);

	const fail = eventToFacts("s1", {
		type: "tool/result",
		seq: 12,
		data: { turn: 2, step: 6, error: { message: "boom" }, message: [] }
	});
	assert.equal(fail[0].ok, false);
	assert.match(fail[0].summary, /失败/);
});

test("eventToFacts: assistant/message 不吞 reasoning，记录 usage", () => {
	const facts = eventToFacts("s1", {
		type: "assistant/message",
		seq: 20,
		data: {
			turn: 3,
			step: 9,
			message: { id: "m1", content: [{ type: "reasoning", text: "思考" }, { type: "text", text: "结论" }] },
			usage: { outputTokens: 123 }
		}
	});
	assert.equal(facts[0].summary, "结论");
	assert.equal(facts[0].outputTokens, 123);
});

test("eventToFacts: 不关心的事件返回 null", () => {
	assert.equal(eventToFacts("s1", { type: "turn/start", data: {} }), null);
	assert.equal(eventToFacts("s1", { type: "custom/plugin/event", data: {} }), null);
});
