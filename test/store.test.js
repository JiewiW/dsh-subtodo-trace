import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, safeSessionId } from "../lib/store.js";
import { RECORD_TYPE } from "../lib/constants.js";

function makeRoot() {
	return mkdtempSync(join(tmpdir(), "subtodo-trace-test-"));
}

test("safeSessionId 防路径穿越", () => {
	const safe = safeSessionId("abc/../evil");
	assert.equal(safe.includes("/"), false);
	assert.equal(safe.includes("."), false);
	assert.equal(safe, "abc____evil");
	assert.equal(safeSessionId(""), "unknown");
});

test("store append 后 read 可还原记录", async () => {
	const root = makeRoot();
	try {
		const store = createStore({ root });
		await store.append("session-1", { type: RECORD_TYPE.MARK, label: "A", next: "B" });
		await store.append("session-1", { type: RECORD_TYPE.FACT, kind: "tool-call" });
		const records = store.read("session-1");
		assert.equal(records.length, 2);
		assert.equal(records[0].label, "A");
		assert.equal(records[1].kind, "tool-call");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("store 并发 append 不产生半行 JSON", async () => {
	const root = makeRoot();
	try {
		const store = createStore({ root });
		await Promise.all(Array.from({ length: 50 }, (_, i) =>
			store.append("session-2", { type: RECORD_TYPE.FACT, seq: i })
		));
		const records = store.read("session-2");
		assert.equal(records.length, 50);
		assert.ok(records.every((r) => Number.isFinite(r.seq)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("store listSessions 按更新时间倒序", async () => {
	const root = makeRoot();
	try {
		const store = createStore({ root });
		await store.append("a", { type: RECORD_TYPE.FACT });
		await new Promise((resolve) => setTimeout(resolve, 5));
		await store.append("b", { type: RECORD_TYPE.FACT });
		const list = store.listSessions();
		assert.equal(list[0].sessionId, "b");
		assert.equal(list.length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
