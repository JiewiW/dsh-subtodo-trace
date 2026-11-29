# dsh-subtodo-trace — 步骤轨迹

[![version](https://img.shields.io/badge/version-0.2.0-blue.svg)](https://github.com/JiewiW/dsh-subtodo-trace/releases)
[![license](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.0--rc.1-orange.svg)](https://github.com/JiewiW/dsh-subtodo-trace)

给 DeepSeek Harness (DSH) 的插件：**机械记录每步事实 + 模型在子任务边界主动打一个语义标签**，在右侧栏「步骤轨迹」标签页呈现，并在设置页提供独立配置选项卡。

仓库：<https://github.com/JiewiW/dsh-subtodo-trace>

## 解决什么

现有的两类方案都不理想：

- `todo_write` 要求开局把全部步骤列好，是"全量预规划"，不适合边想边做；
- `derive-watcher` / `think-summary` 是**后台异步总结**，经常来不及、被跳过，进度断档。

本插件把两件事拆开：

1. **机械事实层**：订阅内核已落盘的 `step/start`、`step/end`、`tool/call`、`tool/result`、`assistant/message`、`turn/end`，逐步写进 JSONL 账本。**零 LLM 调用、零 prompt、不依赖模型配合，永远不会"来不及"**。
2. **模型打点层**：注册 `subtodo_mark` 工具，参数只有 `label`（刚完成的小任务一句话）和 `next`（接下来要做什么一句话）。**由模型自己决定什么时候打点**——在一个小任务收尾或切换工作时调用一次，而不是每步都调。

这样 token 成本从"每步一次 flash 总结"降到"每个小任务一次工具调用 + 零成本事实流"，且语义标签是模型执行流里的同步调用，不存在后台总结被跳过的问题。

**当前**：侧栏是 **subtodo 时间线**——打点段显示模型给的 `label`（一句话总结）与 `next`，未打点段只有 `Step m-n` 范围占位，不再逐条罗列事实，也不自动生成语义摘要。宁可留白，不编"看起来像总结"的假摘要。

> 现实依据：一次 46 步的真实会话里，模型只在 step 11/40/45 打了 3 次点，中间 step 12-39 全程无视提醒。v0.1.0 把这些全堆进一张卡（145 条明细）；后来试过用正文自述 / 工具统计给未打点段自动生成摘要，但"读取 4 · 修改 3"这类统计并不能说明在做什么，遂撤销——现在未打点段只按 turn 边界切成 Step 占位。

## 安装

```bash
# 从 GitHub 安装（推荐）
dsh plugin --profile web add github:JiewiW/dsh-subtodo-trace

# 或本地路径安装（link 到源码目录，改动即时生效）
dsh plugin --profile web add link:D:/dsh/dsh-subtodo-trace
```

`dsh plugin add` 会自动把插件加进 profile 的 `dependencies` 和 `dsh.profile.bundles`。装完重启 DSH 服务。插件会：

- 注册 `subtodo_mark` 工具；
- 在右侧栏注册「步骤轨迹」标签页；
- 账本写入 `~/.dsh/storages/subtodo-trace/<sessionId>.jsonl`。

## 模型怎么用

工具描述已经写进注册契约，模型和你说"开始做某件复杂的事"时会看到它。**触发时机由模型判断**：

- ✅ 读完代码、准备开改 → 打点：`label="梳理清楚 X 的实现"`，`next="改 Y 的判定逻辑"`
- ✅ 一个子任务做完、切换到完全不同的工作 → 打点
- ❌ 每一步都打（浪费 token）——工具描述明确劝阻
- ❌ 单个简单动作（读一个文件）——跳过

`next` 会成为"当前承诺"：下一次 `agent/pre-step` 时轻量注入一句提醒（**用后即删，只注入一次**），形成"承诺 → 执行"闭环。计划有变时，下一个 `subtodo_mark` 更新 `next` 即可。

## 两套 context 注入（并存，可独立开关）

除了工具本身的契约，插件还往模型上下文里放两段提示，走的是 DSH 原生的两条不同路径：

| 注入 | 机制 | 触发时机 | 缓存特性 |
|---|---|---|---|
| **开头工具用法** | `systemPrompt.context` 固定段（名 `dsh:subtodo-trace-tool-intro`） | 会话开头注入一次、每步可见 | 文本恒定 → 内核 `deepEqualJson` 去重只落一条快照 → **稳定前缀，利于 KV 缓存** |
| **周期性打点提醒** | `agent/pre-step` 追加 notice 消息 | 每隔 N 步（默认 8）一次 | 文本恒定（不带"已过 N 步"这类每次变的数字）→ 相邻 notice 尾部可复用缓存；前缀大段始终不受影响 |

周期性提醒只提醒、不强制（不 reject 门禁）：文案明确要求"为这批工作补一条 subtodo 记录"，但模型仍可选择不打点——此时对应区间只留下 Step 占位。**v0.2.0 收紧了文案**：删掉了 v0.1.0 里"若仍在连续子任务中则忽略"那句——真实会话证明那句话给了模型合法跳过的出口，导致后 30 步全程不打点。

> **关于"提醒会不会残留到后续 step"**：DSH 没有 transient/ephemeral 消息机制，注入 context 的消息都会落盘、后续每步都带着。本插件的应对是让文本**恒定**，靠内核去重（开头段）和稳定尾部（周期提醒）把缓存代价压到最低——而不是幻想消息只活一步。前缀大段（历史正文）不受这些注入影响。

## 设置页

DSH 设置页有独立的「步骤轨迹」选项卡（`settings.section` slot，label = 步骤轨迹），可改以下项，**保存后立即生效、无需重启**：

| 设置项 | 默认 | 说明 |
|---|---|---|
| `enableToolIntro` | true | 开头工具用法注入开关 |
| `enablePeriodicReminder` | true | 周期性打点提醒开关 |
| `reminderEveryNSteps` | 8 | 提醒间隔（步），范围 2–100 |
| `enablePromiseInjection` | true | next 承诺注入开关 |
| `enableFacts` | true | 机械事实层开关 |
| `retentionDays` | 30 | 账本保留天数 |

设置读写走 `GET/POST /plugins/subtodo-trace/settings`，持久化到 `~/.dsh/storages/subtodo-trace-settings.json`；坏配置按 schema 回退默认值，绝不打垮插件。

## 侧栏呈现

「步骤轨迹」标签页：

- 顶部下拉选会话（自动定位当前会话）+ 刷新按钮；
- 黄色横幅显示"当前承诺"（最后一个 `next`）；
- 时间线是**卡片列表**：紫色左边框 = 模型打点段（权威语义），灰色 = 未打点占位段；
- 打点卡的 `label` 就是模型写的一句话 subtodo，附 `next`（若有）；未打点卡只有 `Step m-n` 占位 + 工具数；
- **不再逐条罗列事实**——中间的几十步折叠成 `Step m-n`。

**未打点区间**：只在 `turn/end` 真实回合边界切段；每段不读正文、不做工具类别统计，只显示 Step 范围与工具数。模型整段不打点时，侧栏如实显示"这一段没有 subtodo 总结"，而不是补一句看似总结、实则统计的话。

## 设计取舍

- **mark 只写独立 JSONL，不写会话事件流**：自定义事件类型未登记会导致会话 resume 被拒（derive-watcher 需内核补丁绕过），本插件不引入这类风险。代价是 mark 不在 session 事件里，但侧栏读的是自己的账本，够用。
- **事实只存摘要，不存正文全文**：`tool/call` 取工具名+路径/命令，`tool/result` 取首段文本，`assistant/message` 取首个 text 块（reasoning 不进事实），按上限截断。需要细节时按 `(turn, step, seq)` 回查会话日志。
- **写入 fail-open**：任何写账本失败只记日志，不打断主推理流；同会话写入用 promise 串行化，避免半行 JSON。
- **注入用后即删**：`next` 承诺只在打点后的第一步注入一次，不逐步重复，避免 token 浪费。
- **两种注入文本都恒定**：开头段靠内核去重只落一条，周期提醒相邻尾部可复用缓存；刻意不塞动态步数，避免每次都变把缓存打碎。
- **mark 结算"上一段"而非"往后全是它"**：v0.1.0 把打点之后的事实都塞进该 mark 组（一次实测吞了 145 条），侧栏退化成明细堆。v0.2.0 改成 mark 只命名它之前那段，之后另起机械段——语义更符合"刚完成一个小任务时打点"。
- **不生成假摘要**：未打点段只显示 Step 占位。曾试过从模型正文自述或工具类别统计拼"一句话摘要"，但那类文本回答不了"这批步骤在做什么"，反而让侧栏充满噪音，故删除。

## 开发

```bash
npm test          # 30 个单测（事实提取 / 分组占位 / 账本存储 / 设置 / 注入与路由集成）
npm run check     # 语法检查
npm pack --dry-run
```

## 兼容性

- DSH `>=0.2.0-rc.1 <0.3.0-0`；需要 `webServer`、`tools`、`systemPrompt` 服务（shipped base bundle 均有）。
- 客户端侧栏依赖 `dsh-client-ui-slots` 的 `sidebar.right.pane.tab` 插槽；拿不到插槽时静默降级（只不注册标签页，不影响工具与账本）。
