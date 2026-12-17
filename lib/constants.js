/**
 * dsh-subtodo-trace — 常量与数据契约。
 *
 * 账本为每会话一个 append-only JSONL：~/.dsh/storages/subtodo-trace/<sessionId>.jsonl
 * 每行是一条 record，type 区分：
 *   - "fact"  : 机械事实（来自内核 session/event，零 LLM 调用）
 *   - "mark"  : 模型在 subtodo_mark 工具里主动打的子任务标签（带 label + next）
 *
 * 关键取舍：mark 只写本插件自己的 JSONL，绝不 session.append 自定义事件——
 * 自定义事件类型未登记会让会话 resume 被拒（derive-watcher 需内核补丁才绕过）。
 */

export const PLUGIN_ID = "dsh-subtodo-trace";

export const RECORD_TYPE = Object.freeze({
	FACT: "fact",
	MARK: "mark"
});

/** 机械事实种类：只取内核已落盘的 durable 事件，不臆造。 */
export const FACT_KIND = Object.freeze({
	STEP_START: "step-start",
	STEP_END: "step-end",
	TOOL_CALL: "tool-call",
	TOOL_RESULT: "tool-result",
	ASSISTANT: "assistant",
	TURN_END: "turn-end"
});

/** 我们关心的内核 session/event 类型 → 事实种类映射。 */
export const SESSION_EVENT_TO_FACT = Object.freeze({
	"step/start": FACT_KIND.STEP_START,
	"step/end": FACT_KIND.STEP_END,
	"tool/call": FACT_KIND.TOOL_CALL,
	"tool/result": FACT_KIND.TOOL_RESULT,
	"assistant/message": FACT_KIND.ASSISTANT,
	"turn/end": FACT_KIND.TURN_END
});

/** 弱分组用的工具类别（机械信号；模型不打标时的兜底）。 */
export const TOOL_CATEGORY = Object.freeze({
	READ: "read",
	WRITE: "write",
	VERIFY: "verify",
	OTHER: "other"
});

export const TOOL_CATEGORY_LABELS = Object.freeze({
	read: "读取",
	write: "修改",
	verify: "验证",
	other: "其他"
});

/** 单会话账本最多保留的记录数，超出后裁掉最旧（保留 mark）。 */
export const MAX_RECORDS_PER_SESSION = 8000;

/** 账本文件保留天数。 */
export const DEFAULT_RETENTION_DAYS = 30;

export const API = Object.freeze({
	TRACE_SESSIONS: "/plugins/subtodo-trace/sessions",
	TRACE: "/plugins/subtodo-trace/trace",
	SETTINGS: "/plugins/subtodo-trace/settings"
});

export const TAB = Object.freeze({
	ID: "dsh-subtodo-trace",
	KIND: "subtodo-trace",
	TITLE: "步骤轨迹"
});

/** 打点工具描述：明确"只在子任务收尾/切换时调用一次"，不诱导每步都调。 */
export const MARK_TOOL_DESCRIPTION = [
	"Mark a sub-task boundary in the step trace: record a one-sentence label for what was just finished,",
	"and a one-sentence next commitment for what you will do next.",
	"Call it ONCE when a small sub-task completes or you switch to a different piece of work —",
	"NOT on every step, NOT for trivial single actions. Skip it for short linear work."
].join(" ");

/**
 * 会话开头注入：注册为 systemPrompt.context 的固定段（稳定前缀、利于 KV 缓存）。
 * auto-memory 同款机制——每步可见、内容恒定，内核 dedupe 只落一条快照。
 * 告知模型 subtodo_mark 的存在与调用时机；这是"工具用法"常驻说明，不是周期性催促。
 */
// 注意：内核 RuntimeContextProjection.project() 会自动给快照套 <system-reminder> 外壳，
// 因此这里必须是纯文本，不能再手写外壳（cot-anchor 的 EXEC_DISCIPLINE_TEXT 同理）。
export const TOOL_INTRO_CONTEXT = [
	"【步骤轨迹】本次会话已启用步骤轨迹。工具 `subtodo_mark` 可用：",
	"当你完成一个小子任务、或切换到另一件工作时，调用它一次，",
	"传入 `label`（刚完成了什么）和 `next`（接下来承诺做什么）。",
	"不要每一步都调用，琐碎的单个动作也不必标记；短小的线性工作无需打点。"
].join("");

/**
 * 周期性打点提醒的正文（不含动态步数），由 agent/pre-step 每隔 N 步注入一次。
 * 内容恒定 → 相邻两次提醒的 notice 文本一致 → 尾部 KV 缓存可复用；
 * 刻意不带"已过 N 步"这类每次都变的数字，避免把缓存打碎。
 */
export const PERIODIC_REMINDER_TEXT = [
	"【步骤轨迹 · 打点提醒】你已经连续执行了较多步骤。",
	"请现在为这批工作补一条 subtodo 记录：调用 subtodo_mark，",
	"用 label 一句话概括这批步骤完成了什么，用 next 写下接下来承诺做什么。"
].join("");

/**
 * 升级提醒 L2：模型已忽略一次提醒（连续两次到期都未打点）。
 * 语气从"请考虑"转为"立即"，并预告下一步的机械强制，给用户/模型一次自愿打点的机会。
 * 内容恒定（不嵌动态步数）→ 相邻同档提醒尾部 KV 可复用。
 */
export const PERIODIC_REMINDER_TEXT_L2 = [
	"【步骤轨迹 · 打点提醒（加强）】你已连续执行较多步骤且仍未打点。",
	"请立即调用 subtodo_mark 补记：label 概括这批步骤完成了什么，",
	"next 写下接下来承诺做什么。继续忽视，下一步将转为强制打点。"
].join("");

/**
 * 升级提醒 L3：模型已忽略两次提醒（连续三次到期都未打点）。
 * 0.7.0 起这是纯提示层强指令 —— 不再通过 tools.restrict 收窄工具（那会破坏
 * prompt 前缀缓存、压缩失败时把工具卡死为仅 subtodo_mark、并与 dsh-proactive-compaction
 * 的同类 restrict 相交成死锁）。文本恒定（不嵌动态步数），相邻同档尾部 KV 可复用；
 * 用最明确的祈使语气表达"必须现在打点"，效果与旧机制一致但零副作用。
 */
export const PERIODIC_REMINDER_TEXT_L3 = [
	"【步骤轨迹 · 强制打点】你已多次忽视打点提醒。",
	"请立即调用 subtodo_mark 完成打点，不要再用其他工具或纯文本继续推进：",
	"label 概括这批步骤已完成的工作，next 写下接下来承诺做什么。这是本回合必须完成的一步。"
].join("");

/**
 * 设置契约（设置页与持久化共用）。每个字段：默认值 + 类型 + 中文说明。
 * 开放原则：只暴露"用户会想调"的项，内部常量（order、账本名）不开放。
 */
export const DEFAULT_SETTINGS = Object.freeze({
	enableToolIntro: true,        // 会话开头注入工具用法说明
	enablePeriodicReminder: true, // 每 N 步注入一次打点提醒
	reminderEveryNSteps: 10,      // 提醒间隔（步），范围 2..100
	enablePromiseInjection: true, // next 承诺在下一步注入一次
	enableFacts: true,            // 机械事实层是否落账
	enableForceMark: true,        // 连续忽略提醒 ≥2 次时，改用 L3 纯提示层强指令（不再收窄工具）
	retentionDays: DEFAULT_RETENTION_DAYS
});

export const SETTINGS_SCHEMA = Object.freeze({
	enableToolIntro: { type: "boolean", label: "会话开头注入工具用法", hint: "常驻一段说明，告诉模型 subtodo_mark 的存在与调用时机（固定文本，缓存友好）" },
	enablePeriodicReminder: { type: "boolean", label: "周期性打点提醒", hint: "每隔 N 步轻度提醒模型考虑是否该把近期步骤记为一个 subtodo；非强制" },
	reminderEveryNSteps: { type: "number", label: "提醒间隔（步）", hint: "每隔多少步注入一次提醒，范围 2–100", min: 2, max: 100 },
	enablePromiseInjection: { type: "boolean", label: "下一步承诺注入", hint: "打点后把 next 作为当前承诺，在下一次步骤前注入一次" },
	enableFacts: { type: "boolean", label: "记录机械事实", hint: "自动记录 step/tool/assistant 事件作为时间线骨架（零 LLM）" },
	enableForceMark: { type: "boolean", label: "强制打点兜底", hint: "连续忽略提醒 ≥2 次时，改用 L3 强指令提示模型立即打点（纯提示层，不隐藏任何工具，缓存友好）" },
	retentionDays: { type: "number", label: "账本保留天数", hint: "启动时清理超过该天数的会话账本", min: 1, max: 365 }
});

/** 设置持久化文件名（放在 ~/.dsh/storages/ 下，与账本同根）。 */
export const SETTINGS_FILE = "subtodo-trace-settings.json";

/** context 段 order：位于 auto-memory 规则（10000）之后、naonao 唠叨（100000）之前。 */
export const TOOL_INTRO_CONTEXT_ORDER = 20010;
