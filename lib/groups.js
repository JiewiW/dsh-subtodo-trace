/**
 * dsh-subtodo-trace — 分组与呈现：把账本里的 fact + mark 对齐成
 * 「subtodo 总结时间线」。
 *
 * 关键取舍：
 *  - 侧栏只展示模型打点的 subtodo 总结；未打点区间只有 Step m-n 占位卡，
 *    不再用模型正文自述或工具类别统计伪造"一句话摘要"（机械摘要兜底已删除）。
 *  - 唯一保留的机械切段信号是 turn/end（真实回合边界）；工具类别切换不再切段。
 *  - mark 的语义是「刚完成的那一段」：它结算此前的 facts，之后另起新段。
 */
import { RECORD_TYPE, FACT_KIND } from "./constants.js";

/** 压成单行；只用于模型打点的 label/next，长度由工具层裁剪。 */
function oneLine(text) {
	return String(text ?? "").replace(/\s+/g, " ").trim();
}

/** 汇总一段的统计：step 范围、工具数、结果成败。 */
function segmentStats(facts) {
	let stepFrom = null;
	let stepTo = null;
	let turnFrom = null;
	let turnTo = null;
	let tools = 0;
	let failed = 0;
	for (const fact of facts) {
		if (Number.isFinite(fact.step)) {
			if (stepFrom == null || fact.step < stepFrom) stepFrom = fact.step;
			if (stepTo == null || fact.step > stepTo) stepTo = fact.step;
		}
		if (Number.isFinite(fact.turn)) {
			if (turnFrom == null || fact.turn < turnFrom) turnFrom = fact.turn;
			if (turnTo == null || fact.turn > turnTo) turnTo = fact.turn;
		}
		if (fact.kind === FACT_KIND.TOOL_CALL) tools += 1;
		if (fact.kind === FACT_KIND.TOOL_RESULT && fact.ok === false) failed += 1;
	}
	return { stepFrom, stepTo, turnFrom, turnTo, tools, failed, count: facts.length };
}

/** 新建一段。 */
function newSegment(source, label = "") {
	return {
		source,
		label,
		next: "",
		stepFrom: null,
		stepTo: null,
		startedAt: null,
		facts: []
	};
}

/**
 * 把一段 facts 定稿成侧栏卡片：
 *  - mark 段：label/next 来自模型打点，是权威语义；
 *  - 机械段：label 只有 "Step m-n" 占位，不读正文、不做工具统计摘要。
 */
function finalizeSegment(segment) {
	const stats = segmentStats(segment.facts);
	const isMark = segment.source === "mark";
	const range = stats.stepFrom == null
		? ""
		: (stats.stepTo === stats.stepFrom ? `Step ${stats.stepFrom}` : `Step ${stats.stepFrom}-${stats.stepTo}`);

	return {
		source: segment.source,
		label: isMark ? oneLine(segment.label) : (range || "未打点步骤"),
		next: oneLine(segment.next),
		stepText: range,
		stepFrom: stats.stepFrom,
		stepTo: stats.stepTo,
		turnFrom: stats.turnFrom,
		turnTo: stats.turnTo,
		startedAt: segment.startedAt,
		tools: stats.tools,
		failed: stats.failed,
		factCount: stats.count
	};
}

/** 过滤只剩 turn/end 边界事实（无 step、无工具）的空卡。 */
function hasContent(card) {
	return card.stepFrom != null || card.tools > 0;
}

/**
 * 主入口：records（按时间正序）→ 摘要时间线。
 *
 * 切段规则只有两条：
 *  1) 遇到 mark：结算上一段为 mark 卡，之后另起机械段；
 *  2) 机械段内遇到 turn/end：闭合当前段，边界事实进入下一段。
 *
 * @returns {{ groups: Array, marks: Array, markCount: number, currentPromise: string, stats: object }}
 */
export function buildTrace(records) {
	const ordered = Array.isArray(records) ? records.slice() : [];
	const groups = [];
	const marks = [];
	let current = null;
	let lastMark = null;

	const ensureCurrent = (record) => {
		if (!current) {
			current = newSegment("mechanical");
			current.startedAt = record.ts ?? null;
		}
		return current;
	};
	const closeCurrent = () => {
		if (current && current.facts.length) {
			const card = finalizeSegment(current);
			if (hasContent(card)) groups.push(card);
		}
		current = null;
	};

	for (const record of ordered) {
		if (!record || typeof record.type !== "string") continue;

		if (record.type === RECORD_TYPE.MARK) {
			// 打点结算「上一段」；没有上一段时也出一张纯总结卡。
			if (current && current.facts.length) {
				current.source = "mark";
				current.label = String(record.label ?? "");
				current.next = String(record.next ?? "");
				groups.push(finalizeSegment(current));
			} else if (!current) {
				const seg = newSegment("mark", String(record.label ?? ""));
				seg.next = String(record.next ?? "");
				seg.startedAt = record.ts ?? null;
				groups.push(finalizeSegment(seg));
			}
			const mark = {
				id: record.id ?? null,
				ts: record.ts ?? null,
				turn: record.turn ?? null,
				step: record.step ?? null,
				label: String(record.label ?? ""),
				next: String(record.next ?? "")
			};
			marks.push(mark);
			lastMark = mark;
			current = null;
			continue;
		}

		if (record.type !== RECORD_TYPE.FACT) continue;

		// turn/end 是「上一回合结束」的边界信号：留在 N 的段里闭合，不推入下一段。
		if (record.kind === FACT_KIND.TURN_END) {
			closeCurrent();
			continue; // 边界事实只作信号，不进入任何段
		}

		// 关键：不能只依赖 turn/end 切段——内核可能漏发某 turn 的 turn/end
		// （实测 turn3 无边界事件），导致相邻 turn 的 facts 被并进同一段，
		// 被 turnFrom/turnTo 统计成跨 turn「3-4」。故在 facts 的 turn 值变化时直接切段，
		// 以 turn/end 为兜底，双保险。
		if (current && current.facts.length && Number.isFinite(record.turn)) {
			const segTurn = current.facts[0]?.turn;
			if (Number.isFinite(segTurn) && segTurn !== record.turn) {
				closeCurrent();
			}
		}

		ensureCurrent(record).facts.push(record);
	}

	// 收尾：最后一段（打点后的新操作 / 或从未打点的整段）。
	if (current && current.facts.length) {
		const card = finalizeSegment(current);
		if (hasContent(card)) groups.push(card);
	}

	const currentPromise = lastMark?.next ?? "";
	const stats = {
		groupCount: groups.length,
		markCount: marks.length,
		factCount: ordered.filter((r) => r?.type === RECORD_TYPE.FACT).length,
		lastUpdatedAt: ordered.length ? ordered[ordered.length - 1].ts ?? null : null
	};

	return { groups, marks, markCount: marks.length, currentPromise, stats };
}

/** 会话列表视图：给侧栏下拉框用，带每个会话的打点数。 */
export function buildSessionsView(sessions, store) {
	return sessions.map((session) => {
		const records = store.read(session.sessionId);
		let markCount = 0;
		for (const record of records) if (record?.type === RECORD_TYPE.MARK) markCount += 1;
		return {
			sessionId: session.sessionId,
			updatedAt: session.updatedAt,
			markCount
		};
	});
}
