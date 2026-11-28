# dsh-subtodo-trace — 步骤轨迹

[![version](https://img.shields.io/badge/version-0.1.0-blue.svg)](https://github.com/JiewiW/dsh-subtodo-trace/releases)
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

周期性提醒只提醒、不强制：文案是"若已构成可独立命名的子任务就打点，仍在连续子任务中则忽略，由你自行判断"。它解决的是"模型做着做着忘了打点"，而不是每步逼它总结。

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
- 时间线分组：紫色左边框 = 模型打点组（权威语义），灰色 = 机械弱分组（兜底）；
- 每组展示 `label`、`next`、步骤区间，点开看逐步事实（调用 / 结果 / 正文 / 步末）。

**弱分组兜底**：模型整段不打点时，按 turn 边界 + 工具类别切换（读取→修改→验证）机械切段——启发式、不精确，但保证任何会话都有可读骨架，不会出现空白时间线。

## 设计取舍

- **mark 只写独立 JSONL，不写会话事件流**：自定义事件类型未登记会导致会话 resume 被拒（derive-watcher 需内核补丁绕过），本插件不引入这类风险。代价是 mark 不在 session 事件里，但侧栏读的是自己的账本，够用。
- **事实只存摘要，不存正文全文**：`tool/call` 取工具名+路径/命令，`tool/result` 取首段文本，`assistant/message` 取首个 text 块（reasoning 不进事实），按上限截断。需要细节时按 `(turn, step, seq)` 回查会话日志。
- **写入 fail-open**：任何写账本失败只记日志，不打断主推理流；同会话写入用 promise 串行化，避免半行 JSON。
- **注入用后即删**：`next` 承诺只在打点后的第一步注入一次，不逐步重复，避免 token 浪费。
- **两种注入文本都恒定**：开头段靠内核去重只落一条，周期提醒相邻尾部可复用缓存；刻意不塞动态步数，避免每次都变把缓存打碎。

## 开发

```bash
npm test          # 28 个单测（事实提取 / 分组对齐 / 账本存储 / 设置 / 注入与路由集成）
npm run check     # 语法检查
npm pack --dry-run
```

## 兼容性

- DSH `>=0.2.0-rc.1 <0.3.0-0`；需要 `webServer`、`tools`、`systemPrompt` 服务（shipped base bundle 均有）。
- 客户端侧栏依赖 `dsh-client-ui-slots` 的 `sidebar.right.pane.tab` 插槽；拿不到插槽时静默降级（只不注册标签页，不影响工具与账本）。
