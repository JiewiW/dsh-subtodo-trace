/**
 * dsh-subtodo-trace — 账本存储：每会话一个 append-only JSONL。
 *
 * 目录：~/.dsh/storages/subtodo-trace/<safeSessionId>.jsonl
 * safeSessionId 对 sessionId 做白名单化，防路径穿越；原始 id 存在 record.sessionId 里。
 *
 * 写入全程 try/catch，任何失败 fail-open（记录丢失不该打断主推理流），并发事件
 * 用队列串行化，避免 append 交错导致半行。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { MAX_RECORDS_PER_SESSION } from "./constants.js";

export function safeSessionId(sessionId) {
	return String(sessionId ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 160) || "unknown";
}

export function createStore({ root, log = () => {} }) {
	mkdirSync(root, { recursive: true });
	const writeQueues = new Map();

	function fileFor(sessionId) {
		return join(root, `${safeSessionId(sessionId)}.jsonl`);
	}

	/**
	 * append 一条记录。同会话串行化；fail-open（失败只记日志，不抛）。
	 * 用 promise 串行的原因是 cordis 的 waterfall 监听器可能被并发调用，
	 * 两个 append 同时写同一文件会出现半行 JSON。
	 */
	function append(sessionId, record) {
		const key = safeSessionId(sessionId);
		const prev = writeQueues.get(key) ?? Promise.resolve();
		const next = prev.then(() => {
			try {
				const file = fileFor(sessionId);
				const line = `${JSON.stringify(record)}\n`;
				appendFileSync(file, line, "utf8");
				trim(file);
			} catch (error) {
				log(`append 失败 ${key}: ${error?.message ?? error}`);
			}
		});
		writeQueues.set(key, next);
		next.finally(() => {
			if (writeQueues.get(key) === next) writeQueues.delete(key);
		});
		return next;
	}

	/** 超出上限时裁掉最旧记录，但永远保留 mark（语义标签比机械事实更稀缺）。 */
	function trim(file) {
		try {
			if (!existsSync(file)) return;
			const raw = readFileSync(file, "utf8");
			const lines = raw.split("\n").filter(Boolean);
			if (lines.length <= MAX_RECORDS_PER_SESSION) return;
			const kept = lines.filter((line) => {
				try { return JSON.parse(line).type === "mark"; } catch { return false; }
			});
			const recent = lines.slice(-(MAX_RECORDS_PER_SESSION - kept.length));
			const merged = [...kept, ...recent];
			appendFileSyncForced(file, merged.map((l) => l.endsWith("\n") ? l : `${l}\n`).join(""));
		} catch (error) {
			log(`trim 失败 ${basename(file)}: ${error?.message ?? error}`);
		}
	}

	function appendFileSyncForced(file, content) {
		writeFileSync(file, content, "utf8");
	}

	function read(sessionId) {
		const file = fileFor(sessionId);
		if (!existsSync(file)) return [];
		try {
			return readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					try { return JSON.parse(line); } catch { return null; }
				})
				.filter((record) => record && typeof record.type === "string");
		} catch (error) {
			log(`read 失败 ${basename(file)}: ${error?.message ?? error}`);
			return [];
		}
	}

	function listSessions() {
		const out = [];
		try {
			for (const name of readdirSync(root)) {
				if (!name.endsWith(".jsonl")) continue;
				const file = join(root, name);
				try {
					const stat = statSync(file);
					out.push({
						sessionId: name.slice(0, -".jsonl".length),
						updatedAt: stat.mtimeMs,
						size: stat.size
					});
				} catch { /* 文件可能在扫描期间被删，跳过 */ }
			}
		} catch (error) {
			log(`listSessions 失败: ${error?.message ?? error}`);
		}
		out.sort((a, b) => b.updatedAt - a.updatedAt);
		return out;
	}

	function cleanup(retentionDays) {
		const cutoff = Date.now() - Math.max(1, retentionDays) * 86400000;
		let removed = 0;
		try {
			for (const name of readdirSync(root)) {
				if (!name.endsWith(".jsonl")) continue;
				const file = join(root, name);
				try {
					if (statSync(file).mtimeMs < cutoff) {
						unlinkSync(file);
						removed += 1;
					}
				} catch { /* 忽略单文件清理失败 */ }
			}
		} catch (error) {
			log(`cleanup 失败: ${error?.message ?? error}`);
		}
		return removed;
	}

	return { append, read, listSessions, cleanup, fileFor, safeSessionId };
}
