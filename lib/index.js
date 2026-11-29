/**
 * dsh-subtodo-trace — 步骤轨迹插件主入口。
 *
 * 三层职责：
 *  1) 机械事实层：ctx.on("session/event") → facts.js → JSONL 账本（零 LLM）；
 *  2) 模型打点层：ctx.tools.register("subtodo_mark")，模型在子任务边界主动打
 *     label + next，写进同一账本（同步工具调用，不走后台总结，不会被跳过）；
 *  3) next 闭环：agent/pre-step 把上一条 mark 的 next 作为"当前承诺"轻量注入，
 *     每步最多一次、用后即删（避免逐步重复注入浪费 token）。
 *
 * 呈现：webServer 暴露两个只读路由，client.js 在右侧栏注册「步骤轨迹」标签页。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";

import {
	PLUGIN_ID,
	RECORD_TYPE,
	API,
	MARK_TOOL_DESCRIPTION,
	TOOL_INTRO_CONTEXT,
	TOOL_INTRO_CONTEXT_ORDER,
	PERIODIC_REMINDER_TEXT,
	DEFAULT_SETTINGS,
	SETTINGS_SCHEMA
} from "./constants.js";
import { createStore } from "./store.js";
import { createSettings } from "./settings.js";
import { createFactWriter } from "./facts.js";
import { buildTrace, buildSessionsView } from "./groups.js";

export const name = PLUGIN_ID;
export const inject = ["webServer", "tools", "systemPrompt"];

function sendJson(res, status, payload) {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(payload));
}

function readRequestBody(req) {
	return new Promise((resolve, reject) => {
		let body = "";
		req.on("data", (chunk) => { body += chunk; });
		req.on("end", () => {
			try { resolve(JSON.parse(body || "{}")); } catch (error) { reject(error); }
		});
		req.on("error", reject);
	});
}

export function apply(ctx, config = {}) {
	const log = (line) => console.warn(`[${PLUGIN_ID}] ${line}`);
	const ledgerRoot = typeof config?.ledgerRoot === "string" && config.ledgerRoot
		? config.ledgerRoot
		: join(homedir(), ".dsh", "storages", "subtodo-trace");
	const settingsRoot = typeof config?.settingsRoot === "string" && config.settingsRoot
		? config.settingsRoot
		: join(homedir(), ".dsh", "storages");
	const settingsManager = createSettings({ storageDir: settingsRoot, log });
	const settings = settingsManager.current; // live 引用：设置页改完即时生效

	// config 里显式给的值优先级最高（冒烟/测试可覆盖），否则沿用持久化/默认。
	if (Number.isFinite(config?.retentionDays)) {
		settingsManager.update({ retentionDays: config.retentionDays });
	}
	const store = createStore({ root: ledgerRoot, log });

	// ── 1) 机械事实层（受 enableFacts 开关控制，读 live settings）──
	const factWriter = createFactWriter({ store, log });
	ctx.on("session/event", (session, event) => {
		if (!settings().enableFacts) return;
		factWriter(session, event);
	});

	// 活跃会话引用：工具执行时拿 sessionId/turn/step 用（工具 exec 未必带 agent）。
	const activeBySession = new Map();
	ctx.on("session/event", (session, event) => {
		try {
			const sid = session?.id;
			if (!sid) return;
			activeBySession.set(sid, {
				session,
				turn: Number.isFinite(event?.data?.turn) ? event.data.turn : null,
				step: Number.isFinite(event?.data?.step) ? event.data.step : null
			});
		} catch { /* 忽略 */ }
	});

	// ── next 承诺：每会话缓存"当前承诺"，pre-step 注入一次后删除 ──
	const pendingPromise = new Map();

	// ── 2) 模型打点工具 ──
	let toolRegistered = false;
	try {
		ctx.tools.register(defineTool({
			name: "subtodo_mark",
			description: MARK_TOOL_DESCRIPTION,
			parameters: {
				label: {
					type: "string",
					required: true,
					description: "One short sentence: what sub-task was just finished (or what you are switching to). Max ~40 chars."
				},
				next: {
					type: "string",
					required: true,
					description: "One short sentence: the concrete next step you commit to do. Max ~40 chars."
				}
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						marked: { type: "boolean", required: true },
						label: { type: "string", required: true },
						next: { type: "string", required: true },
						step: { type: "integer", required: true }
					}
				},
				render: (_args, value) => [{
					type: "text",
					text: `子任务已记录：${value.label}｜下一步：${value.next}`
				}]
			},
			execute(args, exec) {
				const label = String(args?.label ?? "").trim().slice(0, 200);
				const next = String(args?.next ?? "").trim().slice(0, 200);
				if (!label || !next) throw new Error("subtodo_mark requires non-empty label and next.");

				const sid = exec?.agent?.session?.id ?? null;
				const active = sid ? activeBySession.get(sid) : null;
				const turn = Number.isFinite(active?.turn) ? active.turn : null;
				const step = Number.isFinite(active?.step) ? active.step : null;

				const record = {
					type: RECORD_TYPE.MARK,
					id: `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
					sessionId: sid ?? "*",
					turn,
					step,
					ts: new Date().toISOString(),
					label,
					next
				};
				if (sid) {
					void store.append(sid, record);
					// 承诺入队：下一次 pre-step 注入一次。
					pendingPromise.set(sid, next);
				} else {
					log("subtodo_mark 无会话上下文：本次打点未落账");
				}
				return Promise.resolve({
					marked: true,
					label,
					next,
					step: Number.isFinite(step) ? step : 0
				});
			},
			presentCall: (args) => ({
				card: "generic",
				title: "标记子任务",
				kind: "other",
				rawInput: { label: args?.label, next: args?.next }
			})
		}));
		toolRegistered = true;
	} catch (error) {
		log(`subtodo_mark 注册失败: ${error?.message ?? error}`);
	}

	// 周期性提醒：按 (会话, turn) 记录上次提醒时的 step。
	// 内核 step 每个 turn 都从 1 重新计数，基线必须随 turn 重置；否则 turn1
	// 末的高 step 会让后续所有 turn 的 step-baseline 恒为负，提醒永久停摆。
	const lastReminder = new Map();

	// ── 3) pre-step 注入：① next 承诺（用后即删）② 周期性打点提醒 ──
	// 两者都走 decision.messages append（同 soft-cut notice 形态），一次 next() 调用
	// 合并处理，避免多次 waterfall。两条消息文本各自恒定，相邻注入尾部 KV 可复用。
	ctx.on("agent/pre-step", async (payload, next) => {
		try {
			const sid = payload?.agent?.session?.id ?? null;
			const current = settings();
			const step = Number.isFinite(payload?.step) ? payload.step : null;

			// ① 承诺：仅在开启且有待注入承诺时取用（用后即删，只注入一次）。
			const promise = sid && current.enablePromiseInjection
				? (pendingPromise.get(sid) ?? null)
				: null;
			if (promise) pendingPromise.delete(sid);

			// ② 周期性提醒：按 (会话, turn) 计步，距上次提醒 ≥ N 步才触发。
			// step 在每个 turn 从 1 重数，turn 变化（或 step 回退）即视为新基线，
			// 从本 turn 起点重新累积，避免上一 turn 的高 step 卡死后续所有 turn。
			let due = false;
			const turn = Number.isFinite(payload?.turn) ? payload.turn : null;
			if (sid && current.enablePeriodicReminder && step !== null && step > 0) {
				const prev = lastReminder.get(sid) ?? null;
				const newTurn = !prev || turn === null || prev.turn !== turn || step < prev.step;
				const interval = current.reminderEveryNSteps;
				// 新 turn 从 step 1 重数，基线记 0 → 首个提醒仍落在 step===interval，
				// 与原单 turn 行为（step 8/16/24…）节奏一致。
				const baseline = newTurn ? 0 : prev.step;
				if (step - baseline >= interval) {
					due = true;
					lastReminder.set(sid, { turn, step }); // 只在确实要注入时推进基线
				} else if (newTurn) {
					lastReminder.set(sid, { turn, step: 0 }); // 新 turn 起点，不吞掉首次提醒
				}
			}

			if (!promise && !due) return next();

			const decision = await next();
			if (decision?.kind === "reject" || !Array.isArray(decision?.messages)) return decision;
			const extras = [];
			if (promise) {
				extras.push(createUserMessage({
					content: [{
						type: "text",
						text: `【步骤轨迹 · 当前承诺】你上一步声明的下一步是：${promise}。若计划有变，请在下一个 subtodo_mark 中更新。`
					}],
					source: { kind: `plugin:${PLUGIN_ID}`, plugin: PLUGIN_ID, form: "notice" }
				}));
			}
			if (due) {
				extras.push(createUserMessage({
					content: [{ type: "text", text: PERIODIC_REMINDER_TEXT }],
					source: { kind: `plugin:${PLUGIN_ID}`, plugin: PLUGIN_ID, form: "notice" }
				}));
			}
			return { ...decision, messages: [...decision.messages, ...extras] };
		} catch (error) {
			log(`pre-step 注入失败（透传）: ${error?.message ?? error}`);
			return next();
		}
	});

	// ── 3b) 会话开头注入：工具用法常驻说明（systemPrompt.context 固定段）──
	// 与 auto-memory / cot-anchor 同款：固定文本 → 内核 dedupe 只落一条快照，
	// 每步可见、稳定前缀利于 KV 缓存。开关关闭时 text 返回空串（内核省略该段）。
	// 用 ctx.inject 延迟拿 systemPrompt 服务，避免在未提供该服务的宿主里硬依赖。
	if (typeof ctx.inject === "function") {
		ctx.inject(["systemPrompt"], (scope) => {
			scope.effect(
				() => scope.systemPrompt.context({
					name: "dsh:subtodo-trace-tool-intro",
					order: TOOL_INTRO_CONTEXT_ORDER,
					text: () => settings().enableToolIntro ? TOOL_INTRO_CONTEXT : "",
					interpolate: false
				}),
				"subtodo-trace tool intro runtime context"
			);
		});
	} else if (ctx.systemPrompt && typeof ctx.systemPrompt.context === "function") {
		// 部分宿主直接提供 systemPrompt 服务，退化为直接注册。
		ctx.systemPrompt.context({
			name: "dsh:subtodo-trace-tool-intro",
			order: TOOL_INTRO_CONTEXT_ORDER,
			text: () => settings().enableToolIntro ? TOOL_INTRO_CONTEXT : "",
			interpolate: false
		});
	} else {
		log("systemPrompt 服务不可用：开头工具说明未注入");
	}

	// ── 4) 只读路由 ──
	const webServer = ctx.webServer;
	if (webServer && typeof webServer.register === "function") {
		webServer.register({
			kind: "exact",
			path: API.TRACE_SESSIONS,
			async handler(req, res) {
				try {
					if (req.method !== "GET") { sendJson(res, 405, { ok: false, error: "method not allowed" }); return; }
					const sessions = buildSessionsView(store.listSessions(), store);
					sendJson(res, 200, { ok: true, sessions, toolRegistered });
				} catch (error) {
					log(`sessions 路由异常: ${error?.message ?? error}`);
					sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
				}
			}
		});
		webServer.register({
			kind: "exact",
			path: API.TRACE,
			async handler(req, res) {
				try {
					if (req.method !== "GET") { sendJson(res, 405, { ok: false, error: "method not allowed" }); return; }
					let params;
					try { params = new URL(req.url ?? "", "http://local"); } catch { params = null; }
					const sessionId = params?.searchParams.get("sessionId") ?? "";
					if (!sessionId) { sendJson(res, 400, { ok: false, error: "缺少 sessionId 查询参数" }); return; }
					const records = store.read(sessionId);
					const trace = buildTrace(records);
					sendJson(res, 200, { ok: true, sessionId, ...trace });
				} catch (error) {
					log(`trace 路由异常: ${error?.message ?? error}`);
					sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
				}
			}
		});
		// 设置页路由：GET 读当前设置+schema，POST 合并补丁→校验→持久化→即时生效。
		webServer.register({
			kind: "exact",
			path: API.SETTINGS,
			async handler(req, res) {
				try {
					if (req.method === "GET") {
						sendJson(res, 200, {
							ok: true,
							settings: settingsManager.snapshot(),
							schema: SETTINGS_SCHEMA,
							defaults: DEFAULT_SETTINGS,
							file: settingsManager.file
						});
						return;
					}
					if (req.method === "POST") {
						const body = await readRequestBody(req);
						const patch = body && typeof body.settings === "object" ? body.settings : body;
						const { settings: next, saved } = settingsManager.update(patch);
						sendJson(res, 200, { ok: true, settings: next, saved });
						return;
					}
					sendJson(res, 405, { ok: false, error: "method not allowed" });
				} catch (error) {
					log(`settings 路由异常: ${error?.message ?? error}`);
					sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
				}
			}
		});
	} else {
		log("webServer 不可用：侧栏数据与设置路由未注册");
	}

	// ── 5) 启动期 retention 清理（失败不阻塞，读 live settings）──
	Promise.resolve().then(() => {
		try { store.cleanup(settings().retentionDays); } catch { /* 忽略 */ }
	}).catch(() => {});

	log(`已加载：账本 ${ledgerRoot}，工具 ${toolRegistered ? "已注册" : "未注册"}，设置 ${settingsManager.file}`);
}
