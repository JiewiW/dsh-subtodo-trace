/**
 * dsh-subtodo-trace — 机械事实层：订阅 session/event，把内核 durable 事件
 * 翻译成紧凑事实写进账本。零 LLM 调用、零 prompt、每条事件同步落盘。
 *
 * 摘要只取"动词 + 目标 + 结果"，不存正文全文——账本是可扫的时间线，
 * 不是会话副本。需要细节时按 (turn, step, seq) 回查会话日志。
 */
import {
	RECORD_TYPE,
	FACT_KIND,
	SESSION_EVENT_TO_FACT,
	TOOL_CATEGORY,
	TOOL_CATEGORY_LABELS
} from "./constants.js";

const MAX_TEXT = 160;
const MAX_ARGS = 120;

/** content 块数组 → 首个 text 块的纯文本（reasoning 不进事实摘要）。 */
export function contentToText(content) {
	if (Array.isArray(content)) {
		for (const block of content) {
			if (block && block.type === "text" && typeof block.text === "string") return block.text;
		}
		return "";
	}
	return typeof content === "string" ? content : "";
}

export function clip(text, max) {
	const value = String(text ?? "").replace(/\s+/g, " ").trim();
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** 工具名 → 机械类别（弱分组信号；只读工具默认 read，含 write/edit 的默认 write）。 */
export function categorizeTool(name) {
	const tool = String(name ?? "").toLowerCase();
	if (/(^|[_.-])(read|grep|glob|cat|list|search|view|fetch|ls|find|get)([_.-]|$)/.test(tool)) return TOOL_CATEGORY.READ;
	if (/(^|[_.-])(write|edit|apply|patch|create|delete|remove|mkdir|mv|cp|set)([_.-]|$)/.test(tool)) return TOOL_CATEGORY.WRITE;
	if (/(^|[_.-])(bash|shell|exec|run|test|pytest|npm|pnpm|node|python|curl)([_.-]|$)/.test(tool)) return TOOL_CATEGORY.VERIFY;
	if (tool.includes("subagent") || tool.includes("delegate")) return TOOL_CATEGORY.OTHER;
	return TOOL_CATEGORY.OTHER;
}

/** 工具参数 → 短摘要：优先取常见路径/命令字段，否则退化成截断的 JSON。 */
export function argsToSummary(args) {
	if (args == null) return "";
	if (typeof args === "string") return clip(args, MAX_ARGS);
	if (typeof args !== "object") return clip(String(args), MAX_ARGS);
	const preferred = ["path", "file", "file_path", "command", "pattern", "query", "url", "name", "target"];
	for (const key of preferred) {
		const value = args[key];
		if (typeof value === "string" && value) return clip(value, MAX_ARGS);
	}
	return clip(JSON.stringify(args), MAX_ARGS);
}

function baseFact(sessionId, event, kind) {
	const data = event?.data ?? {};
	return {
		type: RECORD_TYPE.FACT,
		kind,
		sessionId,
		turn: Number.isFinite(data.turn) ? data.turn : null,
		step: Number.isFinite(data.step) ? data.step : null,
		seq: Number.isFinite(event?.seq) ? event.seq : null,
		ts: new Date().toISOString()
	};
}

/**
 * 单条 session/event → 事实记录数组（多数事件产出 1 条，step/end 与 turn/end
 * 可产出 1 条极简边界记录）。返回 null 表示不关心该事件。
 */
export function eventToFacts(sessionId, event) {
	const type = event?.type;
	const kind = SESSION_EVENT_TO_FACT[type];
	if (!kind) return null;
	const data = event?.data ?? {};
	const fact = baseFact(sessionId, event, kind);

	switch (kind) {
		case FACT_KIND.TOOL_CALL: {
			fact.tool = String(data.name ?? "");
			fact.category = categorizeTool(data.name);
			fact.summary = `${TOOL_CATEGORY_LABELS[fact.category]} · ${fact.tool}${argsToSummary(data.arguments) ? ` ${argsToSummary(data.arguments)}` : ""}`;
			fact.callId = data.callId ?? null;
			return [clipFact(fact)];
		}
		case FACT_KIND.TOOL_RESULT: {
			fact.tool = String(data.meta?.name ?? data.name ?? "");
			fact.ok = !data.error;
			const text = contentToText(data.message);
			fact.summary = `${fact.ok ? "完成" : "失败"}${text ? ` · ${clip(text, MAX_TEXT)}` : ""}`;
			fact.callId = data.callId ?? null;
			return [clipFact(fact)];
		}
		case FACT_KIND.ASSISTANT: {
			const message = data.message ?? {};
			const text = contentToText(message.content);
			fact.summary = text ? clip(text, MAX_TEXT) : "(无正文，可能仅工具调用)";
			if (data.usage?.outputTokens != null) fact.outputTokens = data.usage.outputTokens;
			return [clipFact(fact)];
		}
		case FACT_KIND.STEP_START:
			fact.summary = `开始第 ${fact.step} 步`;
			return [fact];
		case FACT_KIND.STEP_END:
			fact.summary = `结束第 ${fact.step} 步`;
			return [fact];
		case FACT_KIND.TURN_END:
			fact.summary = "回合结束";
			return [fact];
		default:
			return [fact];
	}
}

function clipFact(fact) {
	if (typeof fact.summary === "string") fact.summary = clip(fact.summary, MAX_TEXT + 40);
	return fact;
}

/** 创建事实写入器：把 session/event 监听与 store.append 绑定，全程容错。 */
export function createFactWriter({ store, log = () => {} }) {
	return function onSessionEvent(session, event) {
		try {
			const sessionId = session?.id;
			if (!sessionId) return;
			const facts = eventToFacts(sessionId, event);
			if (!facts) return;
			for (const fact of facts) void store.append(sessionId, fact);
		} catch (error) {
			log(`事实提取失败（忽略）: ${error?.message ?? error}`);
		}
	};
}
