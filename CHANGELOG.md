# Changelog
## v0.7.3

- 文档：全文把旧名 `billion-context` 统一为 `dsh-proactive-compaction`（该插件已更名，旧名会把读者引向原作者仓库）。仅注释/文档/测试断言改动，无行为变化。


## v0.7.2

- **按注入通道细化 `source.form`**：两类注入语义不同，不再共用一个值。
  - 当前承诺是状态，新承诺会取代旧承诺 → `form: "latest"`，只保最新一条；
  - 周期提醒每 N 步重发，旧帧压掉后下一次会再来 → `form: "all"`。
- `test/apply.test.js` 的承诺断言改为 `latest`，提醒断言保持 `all`；全量 38/38 通过。

## v0.7.1

- **注入帧对齐 dsh-proactive-compaction `source.form` 规范**：`agent/pre-step` 的两处 `createUserMessage`（当前承诺、周期提醒）原先声明 `form: "notice"`——不在 `all` / `latest` / `protected` 三值内，会被压缩引擎按 `protected` 处理，成为不可压屏障并切碎可压段。现改为显式 `form: "all"`：承诺帧只用一次、内容来自模型自己上一步的 `subtodo_mark` 入参，可重建；提醒每 N 步重发。压掉旧帧零信息损失。
- 配套：`test/apply.test.js` 的承诺注入与周期提醒用例新增 `source.form === "all"` 断言；全量测试 38/38 通过。

## v0.7.0

- **强制打点改为纯提示层，彻底移除 `tools.restrict`**：原 L3 强制档通过 `tools.restrict({allow:['subtodo_mark']})` 把工具集收窄为仅 `subtodo_mark`，实测三个副作用——① 破坏 prompt 前缀缓存（工具列表变更触发系统提示重注入）；② compaction 失败时 disposer 不释放，工具被永久卡死；③ 与 dsh-proactive-compaction 的同类 restrict 相交成死锁。现改为：L3 本身就是一条恒定强指令文本（不嵌动态步数，尾部 KV 可复用），明确要求模型立即打点、不得用其他工具或纯文本继续推进；`pinnedTurn` 退化为纯状态标记（仅用于跨 turn 基线重置），不再隐藏任何工具。`enableForceMark` 设置名保留（兼容既有配置），注释与 hint 改为提示层语义。
- 配套：`lib/constants.js` 的 L3 文案/设置 hint 改为提示层口径；`test/apply.test.js` 两处用例由"测 restrict 调用"改为"验证 L3 强指令注入 + 全程零工具收窄 + 打点归零 + 跨 turn 重置"。全量测试 38/38 通过；3099 独立实例 combo 3 片 `node --check` 通过、页面无 `Failed to load plugins`。

## v0.6.0

- **档位判定改为"连续忽略提醒次数"**：原实现按"距上次打点的间隔倍数"（1/2/3 倍）决定 L1/L2/L3，但打点勤的模型（如平均每 11 步打点一次）比值永远在 1.0 左右，L2/L3 几乎不可能触发。现改为：每次提醒到期仍无打点即累计一次忽略，发出本条前已忽略 0/1/≥2 条分别注入 L1/L2/L3；连续忽略 ≥2 次时进入强制档（开启 enableForceMark 时，当时的实现为 tools.restrict，已在 0.7.0 移除）。打点成功或跨 turn 归零。
- **修复 `lastReminder=null` 基线 bug**：`subtodo_mark` 成功时原先把 `lastReminder` 置 null，下一次 pre-step 会误判为新 turn、把提醒基线归零，导致打点后紧接着 step 11/12、23/24 连发提醒。现改为推进到当前 (turn,step) 并同步归零 ignoredCount。
- 配套更新 L2/L3 常量注释与设置项 hint 口径；新增状态机回归测试（档位升级、打点重置、跨 turn 重置）。

## v0.5.0

- **周期性提醒默认间隔由 8 步改为 10 步**（`DEFAULT_SETTINGS.reminderEveryNSteps`）。
- **新增三级递进提醒**：距上次打点达到 1/2/3 倍间隔时，分别注入「建议 / 加强 / 强制」三种文案（新增 `PERIODIC_REMINDER_TEXT_L2`、`PERIODIC_REMINDER_TEXT_L3`）。每档文案固定，不随步数拼接，保住 prompt 尾部 KV 缓存。
- **新增强制打点状态机**：按会话记录 `lastMark`、`lastReminder`、`pinnedTurn`，三者均带 `(turn, step)`；turn 变化或 step 回退即从新 turn 重新计数，杜绝跨 turn 串味。距上次打点达到 3 倍间隔（连续忽略两次提醒）时，仿 dsh-proactive-compaction 的 force-compress，用 `agent.ctx.get('tools').restrict({ allow: ['subtodo_mark'] })` 把本回合可用工具收窄为仅 `subtodo_mark`，直到打点成功；返回 disposer 存于 `forceReleases`，打点成功后释放，新 turn 首步清理残留（不依赖 idle，防 stop/hard kill 卡死）。若宿主不支持 `tools.restrict`，自动降级为纯提醒。（**注：该 tools.restrict 机制因缓存/死锁副作用已在 0.7.0 移除，此处仅记历史**）
- **新增设置项 `enableForceMark`**（默认 `true`）：可在设置页关闭强制打点，仅保留递进提醒。
- 验证：全量测试 35/35 通过（新增三级提醒、3 倍触发 restrict、打点释放、跨 turn 清残留与重新计步等用例）；独立 profile 3099 端口启动验证通过，插件正常加载、无 `Failed to load plugins`。

## v0.4.1

- **修复侧栏白底白字（浅色主题下文字与底色同色）**：根因是主题色层把 `--dsw-alias-brand-primary` 当成蓝色强调色使用。该 token 实际是「品牌反差色 / 主按钮填充色」——浅色主题为近黑 `rgb(15,17,21)`、深色主题为近白 `rgb(249,250,251)`。插件在浅色主题下把它当填充底色，再配手写 `#fff` 文字，形成白底白字；同类问题还出现在保存按钮（`#fff` 硬编码）。
- **强调色改用真正的蓝色语义 token**：`accent` 由 `brand-primary` 改为 `--dsw-alias-state-business-primary`（浅 `deepseek-500` / 深 `deepseek-400`），双主题都是蓝。
- **「填充 + 文字」改为成对取宿主配套 token**：主按钮与 turn 徽标改用 `--dsw-alias-button-primary-fill` + `--dsw-alias-label-primary-foreground`（浅色白字黑底 / 深色黑字白底），从结构上排除同色可能。移除全部硬编码色值。
- **移除 `var()` 的深色 fallback**：原写法 `var(--x, #23262e)` 在浅色主题下变量缺失时会退化成深底配深字，且会掩盖 token 名拼错。改为不带 fallback，缺失时继承宿主文字色。
- **状态色只做边框/淡底/色点，不做正文字色**：实测 `green-500` / `amber-500` / `red-600` 当正文在浅色底上对比度仅 2.3–2.8，宿主的做法是正文一律走 label 系。`下一步` 提示改为左侧语义竖条 + 主文字色；承诺块、错误、成功提示统一为「淡底 + 同色边框 + 主文字色」的 `noticeStyle`。
- **极小字号文字提级**：三级文字（`label-tertiary`）在浅色底只有 3.71 对比度，全部 10–11px 说明文字改用 `label-secondary`（浅色 5.80 / 深色 9.25）。
- **来源徽标**：文字改 `label-primary`，语义由淡底 + 描边承担（`deepseek-500` 当 10px 文字在浅色底仅 4.23，差 0.27 不达标）。
- **代码字体栈**：设置文件路径改用 `--ds-font-family-code`，避免 Windows CJK 回退到 SimSun。
- 验证：浅色 / 深色两套主题下对右侧栏面板全部 130 个文本节点做 WCAG 对比度实测，均 ≥ 4.5；测试 33/33 通过。

## v0.4.0

- **侧栏步骤轨迹改为倒序显示**：最新一条永远在最上面。渲染前对 groups 取只读反转视图，跨 turn 渐隐分隔线判断同步改为基于倒序后的相邻关系，仍落在正确的 turn 边界上。

## v0.3.1

- **修复内核漏发 turn/end 时的跨 turn 卡**：上版只靠 `turn/end` 边界切段，但实测内核可能漏发某个 turn 的结束事件（本次是 turn 3 无边界记录），导致相邻 turn 的 facts 被并进同一段，侧栏仍显示「turn 3-4」。现改为在 facts 的 turn 值变化时直接切段，`turn/end` 保留作兜底，双保险；新增对应回归测试。所有卡片 turn 归属恢复纯单 turn。

## v0.3.0

- **修复跨 turn 周期性提醒停摆**：提醒基线从「按会话存单个 step」改为「按 (会话, turn) 存 `{turn, step}`」，turn 变化或 step 回退即从新 turn 的 step 1 重新计步。此前 turn 1 末的高 step 会成为永久基线，导致 turn 2 起 `step - baseline >= interval` 恒为假，提醒彻底静默。新增跨 turn 回归测试。
- **修复侧栏卡片误显示跨 turn**：`turn/end` 边界事实此前在闭合当前段后又被推入下一段，使 turn N+1 的卡片混入一条 turn N 边界事实，被统计成 `turnFrom=N, turnTo=N+1`（显示为「turn 1-2」）。现边界事实只作切段信号、不进入任何段，卡片 turn 归属保持纯单 turn。
- **侧栏自动刷新**：移除「刷新」按钮，改为每 2.5 秒自动重拉会话列表与当前轨迹，新打点/新事实落账后自动更新。
- **卡片 turn 标识与分隔线**：每张步骤轨迹卡左上角覆盖小高亮区显示 `turn N`（跨段聚合显示 `turn N-M`）；相邻卡片 turn 变化时插入一条两侧渐隐的高亮横线。
- 测试：新增跨 turn 提醒回归用例与 turn 归属回归用例，全量 32/32 通过。

## v0.2.0

- 侧栏改为 subtodo 时间线：打点段显示模型 label/next，未打点段只给 Step 范围占位，移除机械摘要兜底。
- 收紧周期性提醒文案。

## v0.1.0

- 初始发布：机械事实流 + `subtodo_mark` 打点 + 右侧栏步骤轨迹标签页。
