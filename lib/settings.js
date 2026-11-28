/**
 * dsh-subtodo-trace — 设置项：加载、校验、持久化、运行时热更新。
 *
 * 设计：
 *  - settings 是一个可变对象引用，插件各层（注入、事实层、承诺）每次读它的当前字段，
 *    因此设置页 POST 后即时生效，无需重启。
 *  - 校验按 SETTINGS_SCHEMA 逐字段做类型/范围约束，非法值回退默认值，绝不让坏配置
 *    打垮插件（fail-open 纪律与账本层一致）。
 *  - 持久化用 writeFileSync 整文件覆盖（设置文件很小，无并发写压力）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_SETTINGS, SETTINGS_SCHEMA, SETTINGS_FILE } from "./constants.js";

/** 按 schema 归一化单个字段；非法回退默认。 */
function normalizeValue(key, value) {
	const schema = SETTINGS_SCHEMA[key];
	const fallback = DEFAULT_SETTINGS[key];
	if (!schema) return fallback;
	if (schema.type === "boolean") {
		return typeof value === "boolean" ? value : fallback;
	}
	if (schema.type === "number") {
		const num = Number(value);
		if (!Number.isFinite(num)) return fallback;
		const min = Number.isFinite(schema.min) ? schema.min : -Infinity;
		const max = Number.isFinite(schema.max) ? schema.max : Infinity;
		return Math.min(max, Math.max(min, Math.trunc(num)));
	}
	return fallback;
}

/** 把任意输入对象归一化成完整设置对象。 */
export function normalizeSettings(input) {
	const source = input && typeof input === "object" ? input : {};
	const out = {};
	for (const key of Object.keys(DEFAULT_SETTINGS)) {
		out[key] = normalizeValue(key, source[key]);
	}
	return out;
}

/** 创建设置管理器：返回 live settings 引用 + 更新/持久化方法。 */
export function createSettings({ storageDir, log = () => {} }) {
	mkdirSync(storageDir, { recursive: true });
	const file = join(storageDir, SETTINGS_FILE);
	let settings = { ...DEFAULT_SETTINGS };

	try {
		if (existsSync(file)) {
			const parsed = JSON.parse(readFileSync(file, "utf8"));
			settings = normalizeSettings(parsed);
		}
	} catch (error) {
		log(`设置加载失败，使用默认值: ${error?.message ?? error}`);
	}

	function current() {
		return settings;
	}

	/** 合并补丁、归一化、写盘、返回新设置；写盘失败也返回 ok=false 但设置已生效。 */
	function update(patch) {
		settings = normalizeSettings({ ...settings, ...(patch && typeof patch === "object" ? patch : {}) });
		let saved = false;
		try {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify(settings, null, 2), "utf8");
			saved = true;
		} catch (error) {
			log(`设置写盘失败（本次生效，重启后可能回退）: ${error?.message ?? error}`);
		}
		return { settings, saved };
	}

	function snapshot() {
		return { ...settings };
	}

	return { current, update, snapshot, file };
}
