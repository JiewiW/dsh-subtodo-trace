import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSettings, normalizeSettings } from "../lib/settings.js";
import { DEFAULT_SETTINGS, SETTINGS_FILE } from "../lib/constants.js";

function tempDir() {
	return mkdtempSync(join(tmpdir(), "subtodo-settings-"));
}

test("normalizeSettings: 缺省字段回退默认值", () => {
	const out = normalizeSettings({ enableFacts: false });
	assert.equal(out.enableFacts, false);
	assert.equal(out.enableToolIntro, DEFAULT_SETTINGS.enableToolIntro);
	assert.equal(out.reminderEveryNSteps, DEFAULT_SETTINGS.reminderEveryNSteps);
});

test("normalizeSettings: 类型非法回退默认", () => {
	const out = normalizeSettings({ enableFacts: "yes", enableToolIntro: 1 });
	assert.equal(out.enableFacts, DEFAULT_SETTINGS.enableFacts);
	assert.equal(out.enableToolIntro, DEFAULT_SETTINGS.enableToolIntro);
});

test("normalizeSettings: 数字裁剪到范围并取整", () => {
	assert.equal(normalizeSettings({ reminderEveryNSteps: 0 }).reminderEveryNSteps, 2);
	assert.equal(normalizeSettings({ reminderEveryNSteps: 999 }).reminderEveryNSteps, 100);
	assert.equal(normalizeSettings({ reminderEveryNSteps: 7.9 }).reminderEveryNSteps, 7);
	assert.equal(normalizeSettings({ reminderEveryNSteps: "abc" }).reminderEveryNSteps, DEFAULT_SETTINGS.reminderEveryNSteps);
});

test("createSettings: 初始默认、update 即时生效并持久化、重载恢复", () => {
	const root = tempDir();
	try {
		const first = createSettings({ storageDir: root });
		assert.deepEqual(first.snapshot(), DEFAULT_SETTINGS);

		const { settings: next, saved } = first.update({ enableFacts: false, reminderEveryNSteps: 12 });
		assert.equal(saved, true);
		assert.equal(next.enableFacts, false);
		assert.equal(next.reminderEveryNSteps, 12);
		assert.equal(first.current().enableFacts, false, "live 引用应即时反映更新");

		const second = createSettings({ storageDir: root });
		assert.equal(second.current().enableFacts, false);
		assert.equal(second.current().reminderEveryNSteps, 12);
		assert.ok(second.file.endsWith(SETTINGS_FILE));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("createSettings: 坏文件回退默认不抛", async () => {
	const root = tempDir();
	try {
		const { writeFileSync } = await import("node:fs");
		writeFileSync(join(root, SETTINGS_FILE), "{not json", "utf8");
		const mgr = createSettings({ storageDir: root });
		assert.deepEqual(mgr.snapshot(), DEFAULT_SETTINGS);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
