/**
 * dsh-subtodo-trace — 分组与呈现：把账本里的 fact + mark 对齐成
 * 「带语义标签的步骤时间线」。
 *
 * 双轨：
 *  - 强分组：模型调用 subtodo_mark 打的标签，label/next 填满，权威；
 *  - 弱分组：模型没打标时，按 turn 边界 + 工具类别切换（read→write→verify）机械切段，
 *    保证任何会话都有可读骨架（启发式，不精确，但零成本且永不缺帧）。
 *
 * next 闭环：一个 mark 的 next 会作为下一个 mark 出现前的"当前承诺"展示，
 * 且下一个 mark 的 label 若与该 next 语义相邻，UI 可对照（对齐逻辑不调模型）。
 */
import { RECORD_TYPE, FACT_KIND, TOOL_CATEGORY_LABELS, WEAK_GROUP_IDLE_STEPS } from "./constants.js";

/** 一条记录属于哪个 turn/step 坐标（用于分组边界）。 */
function positionOf(record) {
	return {
		turn: Number.isFinite(record.turn) ? record.turn : null,
		step: Number.isFinite(record.step) ? record.step : null
	};
}

/** 机械事实 → 该事实对弱分组的类别信号；null 表示不作为切换依据。 */
function weakSignal(record) {
	if (record.type !== RECORD_TYPE.FACT) return null;
	if (record.kind === FACT_KIND.TOOL_CALL) return `tool:${record.category ?? "other"}`;
	if (record.kind === FACT_KIND.TURN_END) return "turn-boundary";
	return null;
}

function newGroup(record, source) {
	const pos = positionOf(record);
	return {
		source,
		label: source === "mark" ? String(record.label ?? "") : "未命名步骤段",
		next: source === "mark" ? String(record.next ?? "") : "",
		turn: pos.turn,
		stepFrom: pos.step,
		stepTo: pos.step,
		startedAt: record.ts ?? null,
		facts: [],
		factCount: 0
	};
}

/** 把一个 fact 压进当前组的展示条目（只存必要字段，避免 UI 拉取体积膨胀）。 */
function pushFact(group, record) {
	group.facts.push({
		kind: record.kind,
		turn: record.turn ?? null,
		step: record.step ?? null,
		seq: record.seq ?? null,
		tool: record.tool ?? null,
		ok: record.ok ?? null,
		summary: record.summary ?? ""
	});
	group.factCount += 1;
	const pos = positionOf(record);
	if (pos.step != null) {
		if (group.stepFrom == null) group.stepFrom = pos.step;
		group.stepTo = pos.step;
	}
}

/**
 * 主入口：records（按时间正序）→ 分组时间线。
 *
 * @returns {{ groups: Array, marks: Array, currentPromise: string, stats: object }}
 */
export function buildTrace(records) {
	const ordered = Array.isArray(records) ? records.slice() : [];
	const groups = [];
	const marks = [];
	let current = null;
	let lastSignal = null;
	let lastSignalStep = null;
	let lastMark = null;

	for (const record of ordered) {
		if (!record || typeof record.type !== "string") continue;

		if (record.type === RECORD_TYPE.MARK) {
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
			current = newGroup(record, "mark");
			groups.push(current);
			lastSignal = null;
			lastSignalStep = null;
			continue;
		}

		if (record.type !== RECORD_TYPE.FACT) continue;

		// 没有当前组（会话开头还没打标）→ 先开一个弱组兜底。
		if (!current) {
			current = newGroup(record, "mechanical");
			groups.push(current);
		}

		// 弱分组边界：turn 结束，或工具类别切换且距上次切换已超过 idle 步数。
		const signal = weakSignal(record);
		if (signal && signal !== lastSignal) {
			const pos = positionOf(record);
			const farEnough = lastSignalStep == null || pos.step == null || pos.step - lastSignalStep >= WEAK_GROUP_IDLE_STEPS;
			const isTurnBoundary = signal === "turn-boundary";
			if (isTurnBoundary || farEnough) {
				// 只在当前弱组已有事实时才切（避免空组堆叠）。
				if (current.factCount > 0 && current.source === "mechanical") {
					current = newGroup(record, "mechanical");
					groups.push(current);
				}
				lastSignal = signal;
				lastSignalStep = pos.step;
			}
		}

		pushFact(current, record);
		// turn/end 本身也记一条极简事实，但不让它成为下组的第一条（它只是边界）。
	}

	// 当前承诺 = 最后一个 mark 的 next（下一个 mark 出现前一直有效）。
	const currentPromise = lastMark?.next ?? "";

	const stats = {
		groupCount: groups.length,
		markCount: marks.length,
		factCount: groups.reduce((sum, g) => sum + g.factCount, 0),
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
