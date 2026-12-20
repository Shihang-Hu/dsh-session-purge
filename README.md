# dsh-session-purge

[![self-check](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml/badge.svg?branch=main)](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml)

[English](README.en.md) | 简体中文

> [!IMPORTANT]
> 社区第三方插件，与 DeepSeek 官方无隶属关系；触点均为 Harness 内部实现面（非文档化 API）。
> 兼容基线：`@deepseek-ai/dsh-desktop` **0.3.0-rc.1**（Windows x64，stable 渠道；0.2.1-rc.3/rc.5 于 2026-10-26/30 逐触点审计；0.2.2-rc.2 于 2026-11-12 复核；0.2.2-rc.5 于 2026-12-04 逐触点复核；0.3.0-rc.1 于 2026-12-13 逐触点复核 `dshHomePath`/`sessionQuery`/`sessions`/`sessionProjectionCache`/`sessionPersistence`/`storageDomain`/`workspaceRegistry`/`agents`/`connection.fetch`/`api-session/removed`/客户端槽位与主题 token，未发现破坏性漂移；0.3.0-rc.4 于 2026-12-19 逐触点复核客户端聊天 DOM 触点（`ReasoningRow` 的 `data-variant="think"`/`data-state`/`data-expanded`、`DisclosureRow` 的 `[data-disclosure-row][role="button"][aria-expanded]` 与前导 `button[aria-expanded]`、`ToolRow`/bash 样本/`QuestionToolRow` 的 `data-inspect-scope`+`data-variant`+`data-state`、`ProgramCallRow` 的 `data-program-call`+`data-state`、步骤分组头 `ChatGroupSeat.tsx` 的 `[data-step-process]`/`data-group-expanded-mode`/`button[data-process-activity][aria-expanded]` 与 `TextShimmer.tsx` 的 `data-shimmer`）；0.5.46 起自动范围只保留 Think 行与步骤分组头，工具卡片触点改为仅排除（不点击、不追踪，由混合 DOM 单测覆盖），未据此重新做宿主源码复核；真机验证记录见「已知限制」末条）。nightly/alpha 更新可能**静默破坏兼容**——升级 DSH 后先运行 `npm test`（应 **155/155**）。

> [!WARNING]
> **删除即永久，无回收站**；脱敏只改写本地日志文件，**不能替代密钥轮换**。

管理 DeepSeek Harness 会话数据的两个操作：

- **永久删除**：磁盘日志 + 投影缓存 + 工作区记账 + 工具输出临时文件，级联清除全部子代理会话；
- **原地脱敏**：把敏感值（完整值/前缀）掩码写入会话 zstd 日志，保留历史，帧结构不变。

## 入口

| 入口 | 位置 |
|---|---|
| 设置 → **会话清理**（底部「对话显示」块） | 「运行中自动展开思考与步骤分组头，完成后自动折叠（工具调用不自动展开）」开关（默认开启）；自动展开/折叠只覆盖 Think/推理行与为露出组内思考所需的步骤分组头（工具调用卡片不自动展开、不自动折叠、不追踪）、关闭方式与已核实的内部 DOM 触点见「对话显示：自动展开与折叠」 |
| 设置 → **会话清理** | 按工作区分组的会话列表，组头默认全部收起（搜索时自动展开）；单会话删除（同一位置点击两次确认；Esc、10 秒超时，或点击其它按钮/空白处撤防）、脱敏对话框、「删除工作区」（组头固定位置两次点击；成员运行中整体 409 拒绝；部分失败保留工作区并逐条报告）、「删除全部已归档」（列表上方独立操作条；范围=面板数据集中全部带「已归档」标记的会话，不受搜索与「仅缓存记账」筛选影响；两击确认、逐条调用单会话删除路由、运行中的跳过、驻留的照删、可中途停止；结果按已删除/原本已不存在/未处理/跳过/失败逐项报告）、搜索与"仅缓存记账"筛选；无 header 的纯磁盘目录也会列出（标记「仅磁盘日志」），父会话已不存在的孤儿子代理以「孤儿子代理」标记列出。上次删除后残留的缓存记账会在下次打开面板时自动收尾，不再需要第二次手动删除 |

面板顶部有「会话清理」标题、单行说明与分隔线。状态颜色：红=删除/armed，蓝=运行中，琥珀=仅缓存/仅磁盘残留，灰=归档/驻留/元信息。会话行操作区提供独立的「复制 ID」按钮（成功后原地显示「已复制」），删除按钮固定在最右。工具栏只保留视图、搜索与刷新控件；列表上方的批量操作条首行显示「全部已归档 N 个会话 · 大小」（N 含运行中，大小只计可删会话，0 时不显示），右侧「删除全部已归档（M）」的 M 是本次可删个数。第一次点击后操作条转红、首行变为删除预览（个数与大小），按钮变为「确认删除 M 个 · X MB」并固化该范围，第二次才执行；与行删除、工作区删除共用撤防规则且同一时刻只有一处布防。执行时逐条走单会话删除路由、同一时刻仅一个请求在途，按钮显示「删除中 i/n」，再次点击在当前请求完成后停止；运行中的跳过，驻留的照删。全部已归档都在运行时按钮显示「暂无可删除」并禁用、次行以警示色提示；没有已归档会话时操作条隐藏（已布防的快照除外：刷新后仍可见可点）。删除结果以底部居中固定通知显示（释放字节、级联数与深度截断、临时清扫摘要与预算上限、驻留与延迟收尾提示；批量删除另列出原本已不存在、未处理、跳过与失败的会话及原因），不参与列表布局、不会推动滚动位置，可点 × 或按 Esc 关闭，15 秒后自动消失；脱敏完成视图列出帧数与替换数。脱敏对话框配色全部取宿主主题 token，跟随深浅色；请求等待期间可点「取消等待」放弃客户端等待（宿主可能仍在后台执行，随后需刷新列表确认结果）。

## 语言

设置导航项、面板与脱敏对话框跟随 DSH 客户端 `locale` 服务的当前语言。客户端插件声明 `locale` 依赖，只在宿主提供该服务后才注册（不会在桌面端异步读取语言前误用静态入口的 `<html lang="en">`），并在整个插件生命周期订阅语言变化：中文文案保持原样，英文界面使用内置英文词典（静态文案、全部摘要句与宿主错误均已覆盖），切换语言后设置导航标签、已打开的面板与对话框都会更新。仅在无法访问 `locale` 服务的退化环境回退 `<html lang>` 与浏览器语言。宿主错误响应同时提供中文 `reason` 与英文 `reasonEn`，脱敏单文件条目另带 `errorEn`/`noteEn`，客户端按当前语言选用；旧宿主缺少这些字段时回退中文原文。

## 对话显示：自动展开与折叠

设置 → **会话清理** 面板底部的第二个块「对话显示」（位于「重置页面 UI 布局」块之后）提供开关「运行中自动展开思考与步骤分组头，完成后自动折叠（工具调用不自动展开）」，**默认开启**。开启时只自动处理 Think/推理行与为露出组内思考所需的步骤分组头；工具调用卡片不会被自动展开、自动折叠，也不参与追踪与归属。开关持久化在 `localStorage['dsh.session-purge.auto-disclosure']`（值为 `'1'`/`'0'`；缺失或非法值视为开），切换立即生效、无需重载：关闭后立即停止 DOM 观察与一切自动点击，已展开的行/分组保持现状；被动的 `click`/`keydown`/`composition` 监听仍保留（只记录你的手动接管与输入法组合状态，不触发任何点击）；重新开启会按当前运行状态扫描一次；关闭期间已经结束的行/分组保持现状，不再自动折叠。关闭方式：在「对话显示」里取消勾选；或在控制台执行 `localStorage.setItem('dsh.session-purge.auto-disclosure','0')` 后重载页面；删除该键则恢复默认开启。

- 开启时，聊天视图中 `data-state` 为 `preparing`/`running` 的可折叠 Think/推理行与活跃的步骤分组头会自动展开；工具调用卡片不在自动范围内。状态离开进行中（`ok`/`error`/`stopped`，分组为 `data-shimmer` 消失）后仅收起由本插件展开且未被你手动接管的行/分组，历史行与已关闭历史分组不触碰。**所有自动点击都由一个串行调度器发出**：任一自动点击（行或分组，展开或折叠）立刻结束本评估批，未评估及新到的候选只留在 `pending`；该 flow 的冷却屏障只由所属 `[data-conversation-scroll]` 自己的 `scrollend` 或一次性 120 ms 兜底释放，且全局必须所有 flow 的冷却屏障都释放才允许下一次自动点击。新挂载的聊天列或启动时已存在的列先等宿主恢复滚动稳定（同一套屏障）；冷加载空列只有加载占位、尚未等到首批可评估行时，首批行到达会取消旧计时并从该提交重新计满 120 ms。因此同一批后续运行行不会跟着第一行被连续合成点击，而会等先展开的结果稳定后逐个展开。
- **工具调用卡片完全排除（含标记重叠硬化）**：候选选择器只匹配 Think 行 `[data-variant="think"][data-state]` 与步骤分组 `[data-step-process]`；通用 `ToolRow`、`QuestionToolRow`（前导按钮）、`SkillRow`、`PresentRow`、`CordisDefineRow`、`CuaActionRow`（`cua` 动作）的 `[data-tool][data-state]`、独立 `bash-sample` 的 `[data-sample][data-state]`、`ProgramCallRow` 的 `[data-program-call][data-state]` 即使运行中、可折叠或已结算，也不会被点击、追踪或计入归属。`AUTO_DISCLOSURE_TOOL_ATTRS`（`data-tool`/`data-sample`/`data-program-call`）与 `autoDisclosureHasToolMarker` 进一步兜底：`findAutoDisclosureControl`/`readAutoDisclosureRow` 先于 Think/分组分支拒绝任何带工具标记的节点，`autoDisclosureRowsIn`/`autoDisclosureHasRows`、`queueRows` 与变更观察器的 host 收集也过滤它们，所以即使人造节点同时带 `data-variant="think"`（或 `data-step-process`）与工具标记，也不会入队、点击、追踪或被记为手动接管；读取函数与控件查找对非 Think、非分组元素同样直接拒绝。`cordis_run`/`cordis_stop`/`cordis_undefine` 不可折叠卡片、`schedule_create`、运行期本就没有 DisclosureRow 控件的 `skill`/`present`、重试/命令状态行等同样不在范围；工具卡片由宿主或读者自己展开/收起，插件不干预，真实 Think 行与步骤分组不受硬化影响。
- **步骤分组头（standard/compact「工作明细」模式）**：运行中轮次的步骤分组头活跃时（头部标题的 `TextShimmer` 带 `data-shimmer`）自动展开，活跃信号消失（分组关闭、`data-shimmer` 与装饰子树被移除）后自动折叠；仅折叠由本插件展开且未被手动点击/按键接管的分组。平铺模式（根带 `data-group-expanded-mode`，头部隐藏）跳过；已关闭的历史分组与整轮 `TurnProcessNodeView` 不触碰。分组头展开时，组内 Think 行（折叠状态下也已挂载）会进入待评估队列，在本次点击的冷却屏障释放后逐个自动展开（运行中的展开、历史/已结算的不动，结束后折叠）；组内工具行不在候选内，永远不会被排队点击。只有分组头会在点击前用 `focus({ preventScroll: true })` 预置焦点：宿主分组头 handler 会同步 `focus()`，预置后该次 focus 不滚动聊天视图；普通 DisclosureRow 控件宿主并不聚焦，插件也不再预聚焦，仅在点击确实移走焦点时以 `preventScroll` 恢复（无有效焦点前驱则 `blur()`）。
- **输入法组合期间暂缓**：插件在 `document` 捕获阶段跟踪 `compositionstart`/`compositionend`；正在组合时所有自动点击（行展开/折叠、分组头）一律暂缓且不消耗重试额度，`compositionend` 之后再等一个宏任务补扫（让输入框/编辑器的 `compositionend` 处理器先结束）再执行，不轮询、不打断选词。普通行点击不移动焦点，分组头在非组合时才会短暂预聚焦并恢复，因此自动展开/折叠不会结束进行中的 IME 组合。
- **手动操作优先**：只折叠由本插件自动展开、且此后未被你手动操作过的行/分组。只有真正激活该行/分组的 DisclosureRow 控件——点击行控件/前导按钮/步骤分组头，或对控件按 Enter/Space——才算接管；点击摘要里的文件链接、问答行的「打开面板」按钮等会 `stopPropagation` 或位于控件之外的子控件不会误记。已完成的历史行与已关闭的历史分组一律不触碰。键盘焦点位于已展开内容内部时，自动折叠会跳过并把该行/分组交还给你，避免卸载或隐藏当前焦点；开关关闭期间的手动点击/按键仍会被记住，重新开启后继续优先。
- **触点是 DSH 客户端内部 DOM 契约，不是文档化 API**；0.5.46 的自动范围只用以下触点（于 **2026-12-19–20** 对照安装版 **0.3.0-rc.4** 源码逐触点核实）：`ReasoningRow`（`data-variant="think"`、`data-state="running"|"ok"`、`data-expanded`）、`DisclosureRow` 共享原语（`[data-disclosure-row][role="button"][aria-expanded]`；无 `expandOnRowClick` 时为 `[data-disclosure-row]` 内的前导 `button[aria-expanded]`；`onClick`/`onKeyDown` 只在其自身或内部控件激活时切换）与步骤分组头 `ChatGroupSeat`（根 `[data-step-process][data-chat-group-key]`、平铺标记 `data-group-expanded-mode`、头部 `button[data-process-activity][aria-expanded]`，`onClick` 先 `focus()` 再 `toggle()`）加 `TextShimmer`（活跃时外层 span 的 `data-shimmer`）。`ToolRow`/`QuestionToolRow`/`SkillRow`/`PresentRow`/`CordisDefineRow`/`CuaActionRow`（`data-tool` + `data-state`）、`bash-sample`（`data-sample` + `data-variant` + `data-state`）与 `ProgramCallRow`（`data-program-call` + `data-state`）在同一轮源码复核中确认过标记，但 0.5.46 起只作为排除项：带任一工具标记的节点（即使同时带 Think/分组标记）会先被 `autoDisclosureHasToolMarker` 拒绝，不在选择器与读取函数接受的形状内，运行中/结算后都不点击、不追踪；未据此重新做宿主源码复核。`ToolRowState` 取值为 `preparing`/`running`/`ok`/`error`/`stopped`（Think 行实际只渲染 `running`/`ok`；`preparing` 与 `running` 视为进行中、`ok`/`error`/`stopped` 视为已结算，步骤分组的活跃/关闭由 `data-shimmer` 映射）。宿主后续改版可能让该功能静默不生效（找不到控件或属性缺失时直接跳过、绝不抛错），不影响面板其它功能。
- 实现细节：运行时是**每 flow 一个 settle barrier + 全局串行点击门禁**，但候选只来自未被工具标记否决的 Think 行与步骤分组（工具卡片及带工具标记的重叠节点既不入选择器也不入队列）。屏障只认所属 scroller 的 `scrollend`（`event.target === scroller`）或一次性 120 ms 兜底；每个 flow 同时至多一个屏障，后到行与提交只复用不重置计时，空加载列首批行是唯一允许从提交重计的情形。任何点击后立即停止本批；迟到的 React 异步 `aria-expanded=false` 提交若落在点击冷却之后，会从实际提交再起冷却，若已有屏障则复用；全局门禁从所有 `click` 屏障事实推导，因此两个 flow 的点击屏障重叠时必须等全部释放。冷启动、切回视图、重开开关、关闭或 dispose 都会取消未到期的 timer/listener，`barrier.finished` 与 `barriers.get(flow) === barrier` 使旧回调/无关 scrollend 无效。`MutationObserver` 只订阅 `data-state`、`data-expanded`、`aria-expanded`、`data-shimmer`、`data-group-expanded-mode` 与 `childList`（`subtree`），按记录增量入队、微任务合并，仅启动/重开做一次全量扫描；新节点只在其子树查询并按 `record.target.closest(...)` 覆盖移除 shimmer 等场景。每行/分组归属收成 `opening`（已派发展开，等宿主确认）/`owned`（确认由本插件打开）/`closing`（已派发收起，等确认），`paused` 只表示开关关闭期间；真实手动激活进入粘性 `readerOwned` WeakSet 并立即丢弃 tracked，焦点进入展开内容也释放归属，关闭期间的手动选择与组合状态保留。折叠点击后若行内变更在冷却窗口内触发节流重评（返回 `action=null`），保留条件是 `retryBudgetLeft || finalAttemptCooling`：该行/分组仍展开、仍为 `closing`，且还有剩余重试额度（`attempts < 3`），或最后一次 `collapse` 仍处于 1 秒同动作节流/确认窗（`now - lastActionAt < 1000`）；这使最后一次（第 3 次）点击被忽略后的迟到 `aria-expanded=false` 提交也能触发冷却。超过窗口后的惰性重评，以及历史行、已确认关闭、额度耗尽、断连或不可读条目照常释放。`tracked` 仅保留正在运行或仍需归属记账的行/分组，移除子树立即释放，历史行不建条目；`trackedCount` 只是 `__internals` 测试只读计数。只有成功派发的点击扣重试额度，展开确认后重置使折叠仍有独立 3 次预算；1 秒同动作节流、未派发不扣额度、`compositionend` 后宏任务补扫均保留。

## 页面布局重置

客户端无内置入口；「会话清理」面板底部提供指令（F12 → Console 粘贴执行；重载后空白则手动重启客户端）：

```js
['dsh.sidebar-right.v1','dsh.sidebar-browser.v1','dsh.workspace.view.v5','dsh.conversation.contentWidth','dsh.trajectory'].forEach(p=>Object.keys(localStorage).filter(k=>k.startsWith(p)).forEach(k=>localStorage.removeItem(k)));
location.reload();
```

只清布局白名单（前缀匹配覆盖按会话键），不动快捷键、草稿、终端与计划任务。备选：更宽 `localStorage.clear()`；更严（精确边界 + 旧启动标记键）：

```js
['dsh.sidebar-right.v1','dsh.sidebar-browser.v1','dsh.workspace.view.v5','dsh.conversation.contentWidth','dsh.trajectory.duration','dsh.trajectory.jsonStringWrapping','dsh.session-purge.reset-layout-on-boot'].forEach((p)=>Object.keys(localStorage).filter((k)=>k===p||k.startsWith(p+'.')).forEach((k)=>localStorage.removeItem(k)));location.reload()
```

## 删除语义

摘要（完整顺序、护栏与接口字段见 [docs/semantics.md](docs/semantics.md)）：

- 枚举与来源：`sessionQuery.listSessions()` 给出会话/驻留/子代理图；标题优先取 `sessionProjectionCache`（按 header 校验），面板尺寸优先取 `sessionPersistence.list()` 的快照，只有仅缓存记账与纯磁盘残留行才遍历目录；投影缓存行与工作区记账分别经 `storageDomain` 的 `session_projcache`、`workspace` 域清理，并做文件层兜底；
- 顺序与护栏：先删日志并验证删净，再清记账；运行中拒绝（409，级联与工作区都先预检整棵树）、级联深度上限 8、符号链接一律拒删、路径必须落在预期根内、删除/脱敏前用 `sessionPersistence.stat().location` 交叉校验（不符以 503 fail-closed）；
- 延迟残留：每次成功删除写入 `$DSH_HOME/state/dsh-session-purge/tombstones.json`（0.5.29 及更早把同一文件放在 `storages/`，0.5.30 首次读取自动迁移）；下次打开面板先自动收尾，不再需要第二次手动删除；
- TEMP 清扫按内容归因、受文件数/字节预算约束；预算中断时去重汇总 `tempSweepTotal` 也会带上 `budgetHit: true`（即使中断前已清扫过目录，面板仍会提示可能仍有残留）；重复删除复用短 TTL 的内容缓存（2 秒内写过的文件不进缓存）；被占用目录计入 `tempSweepErrors`，不让已完成的删除报错；
- 「删除全部已归档」不新增路由：逐条调用单会话删除路由，按条独立执行、不是事务。

## 脱敏语义

摘要（完整校验/回滚规则见 [docs/semantics.md](docs/semantics.md)）：逐帧解压 → 单遍替换 → 逐帧重压缩，帧数与行结构不变；所有完整值与前缀规则在**单遍**内匹配（长值优先，后续规则不会改写已插入的掩码，相同掩码的命中数累加）；改写先写入同目录临时文件并完整校验，再原子替换原日志（保留文件权限）；写回前落备份，替换后再读回校验，失败恢复原文件或保持原文件不动，**成功即删备份**；`secrets`（完整值，掩码保留前 4 位与长度）与 `prefixes`（保留前缀、清除其后连续字母数字）两档；仅“运行中”拒绝（409），对界面中打开的会话给警告但不阻断。同一会话的脱敏请求互斥：已有请求在途时新请求返回 409（含英文提示），成功或失败后都会释放锁。实现有界且让出事件循环：先 `stat` 预检单日志磁盘上限 **64 MiB**，解压/脱敏文本累计 **256 MiB**、单帧 **32 MiB**、单行 UTF-8 字节上限 **8 MiB**（脱敏前原文与脱敏后文本分别检查，跨帧拼装为同一行并在 join/`JSON.parse` 前拒绝）、最多 **500000** 帧，zstd 解压/压缩与回读均异步、按帧处理；暂存按 ≤1 MiB 目标合并，每次 `writeFile` 严格 ≤1 MiB（单个更大压缩帧切片追加）。超限的单个文件以双语 413 语义错误拒绝、原文件不动，其它文件继续；仅跨帧存在的敏感值不再被报告为“无匹配”，脱敏后仍检出时以双语 500 拒绝且不改写原文件。帧边界切在多字节码点内部时按字节无损处理（合法 UTF-8 游程照常替换、原始非法字节与边界片段原样保留），不再注入 U+FFFD。陈旧锁只按 PID 回收：活 PID 永不因年龄被抢；死 PID/过期损坏锁通过按陈旧代隔离的原子 guard 回收，并发回收只一个赢家，迟到者不会删新锁（依赖硬链接文件系统，细节见语义文档）。

## 目录结构与接口

完整目录树与四个路由的请求/响应字段见 [docs/semantics.md](docs/semantics.md)。四个路由注册在 `ctx.connection.fetch`，由 DSH 统一执行 Host/Origin 校验与 Peer 认证，只允许 owner Peer 调用；插件不维护自己的 loopback/Origin 判断。

## 安装（会修改 DSH profile）

克隆或下载本仓库（无 npm 依赖），然后**二选一**：把 `dsh-session-purge` 放入 profile 的 bundles 列表，或在目标 profile 的 `cordis.patch.yml` 中 `insert` 一行 `name: 'dsh-session-purge'`。二者都做会加载两次。

> 0.5.22 起宿主路由注册在 `ctx.connection.fetch`；0.5.23 的延迟残留自动收尾、0.5.29 的宿主加固与 0.5.30 的标题/尺寸来源、TEMP 清扫内容缓存与 tombstone 迁移也在宿主半。**含宿主半改动的版本**更新已安装副本后需要重启客户端一次（HMR 只会重载插件行/客户端 bundle，不会替换已经注册的旧 `/_dsh/...` 路由，也不会重建插件实例，自动收尾的进程栅栏依赖新实例）；**纯客户端版本**（0.5.27/0.5.28 等）只需重载页面以加载新 bundle；0.5.47 的脱敏加固在宿主半，更新后同样需重启客户端一次。

## 测试

GitHub Actions 在**任意分支的 push** 与 **pull request** 上自动运行自检（Ubuntu + Windows × Node 24）：语法检查、包表面/元数据/文档一致性自检、完整运行时测试与 `npm pack --dry-run`；徽章见页首。

本地等价命令（仓库 clone，Node ≥ 24.9）：

```bash
npm run verify   # check + self-check + test
```

当前 **155/155**（Node 24.21.0；宿主 105、客户端 50；自旧版 118 增加 37 条。无 zstd 的运行时按原逻辑跳过脱敏用例，DSH 0.2.2 基线要求 Node ≥24.9）。0.5.44 宿主新增 15 条回归：活 PID 即使老化 48 小时也不被抢；迟到回收者观察到旧锁后不会删除另一请求刚建立的新锁；并发回收陈旧锁恰一个赢家且无 guard 残留；死 guard 可被更高 epoch 接管、活 guard 409 可重试、损坏 guard/损坏锁/释放 token 校验；超限文件仅凭 `stat` 拒绝且零读取；zstd 炸弹单帧与总输出上限；脱敏文本增长、结果日志和帧数上限；仅注入异步 zstd、心跳仍推进、按 ≤1 MiB 分块 append；多字节中文/emoji 与跨帧拆行；跨帧拆敏感值仍被全局检查拒绝；多帧回读失败精确回滚；单文件超限隔离且同会话健康日志仍成功。0.5.45 客户端重构保留原有 45 条（仅按统一冷却语义调整时序断言），并新增 3 条决定性回归：同批/新到运行行在展开点击后必须等所属 scroller 稳定；迟到异步折叠提交从提交起获得冷却且不重置已有屏障；两个 flow 的 click barrier 重叠时全局门禁必须等全部释放（第一条在旧 0.5.43 上失败：第二行被立即点击；第三条在单指针中间实现上失败）。0.5.46 收敛自动范围（客户端 48→50，净增 2 条）：删除旧的工具卡片专用“仅真实 DisclosureRow 激活算手动接管”用例（关键手动接管断言并入只覆盖 Think 行的 Think 运行时测试，Think 运行时测试同步更新标题与断言）；混合 DOM 排除回归把旧工具卡片覆盖用例改写为 `data-tool`/`data-sample`/`data-program-call` 各形态（`skill`/`present`/`cordis_define`/`cua`/bash 样本/通用 `ToolRow`/`ProgramCallRow`/问答前导按钮）以及 Think+工具标记、带工具标记的伪分组，运行中与结算后 0 点击、0 预聚焦、不入 `tracked`，手动点击伪重叠节点也不触发插件接管，同时确认插件拥有的 Think 行与活跃组头仍正常展开/折叠；新增 3 条独立回归块：① 组头先展开、组内运行中 Think 行在冷却释放后逐个展开且工具行 0 点击；② 首次折叠冷却期行内变更 requeue 后保留 `closing` 归属，迟到提交仍冷却下一 Think/组头，其收尾边界段再等 1 秒重评确认额度耗尽后释放（0 点击、`tracked` 归零）；③ 前两次折叠被忽略、第 3 次（最后一次）折叠点击后在 120 ms 冷却窗内插入行内变更 requeue，冷却释放时仍在 1 秒同动作窗口内，故保留 `closing`，宿主迟到的 `aria-expanded=false` 提交新起 120 ms 冷却，下一 Think 与组头冷却期 0 点击、释放后逐个展开。0.5.47 宿主脱敏修复（宿主 88→105，新增 17 条回归）：单行硬上限 `REDACT_MAX_LINE_BYTES = 8 MiB`（UTF-8 字节，原文与脱敏后文本分别计、跨帧拼装为同一行，超限在 join/`JSON.parse` 前按文件双语 413，原文件不动）；仅跨帧敏感值即使逐帧无替换也走全局检查，检出后双语 500 拒绝且不写回，正常无命中仍 `changed: false`；暂存每次 `writeFile` 严格 ≤1 MiB（大于 1 MiB 的单个压缩帧切片追加，首片 `wx` 后 `a`）；恰达累计输出上限（默认 256 MiB；单测注入 `maxOutputBytes: 100` 验证）后合法空 zstd 帧通过并保留，任何正输出帧仍 413；逐帧替换改为按字节无损（`isUtf8` 快路径与严格 RFC 3629 的 `utf8SequenceLength`，Pass 1/2 共用 `redactFrame`），帧边界切开多字节码点不再注入 U+FFFD。新增回归覆盖：单行上限常量导出；仅跨帧敏感值 500 且无写入；正常无命中不变；跨帧超长行与脱敏增长超限 413 且原文件隔离保留；恰达 8 MiB 的多字节/转义/等长掩码行接受、无尾换行末行 EOF 检查、按 UTF-8 字节一字节超限拒绝；大压缩帧暂存每次写入 ≤1 MiB；恰达输出上限 + 空帧接受并保留全部帧、多字节一字节超限拒绝、非空 1 字节尾帧拒绝；跨帧多字节敏感值 500、无命中不虚增行、128 字节上限下等长替换无损、真实增长超限 413、真正畸形字节逐字节保留且合法游程仍替换；`utf8SequenceLength` RFC 3629 表驱动边界。实现者另报告的合成基准（非真实 DSH 日志、本轮未复跑）：48 MiB 单行旧版完成替换（约 2999.4 ms / 最大事件循环间隔 373 ms / 增量 RSS 约 509.2 MiB），0.5.47 直接 413（约 677 ms / 60.3 ms / 157.2 MiB）；紧贴 8 MiB 上限的单行可成功脱敏（约 396.7 ms / 63.5 ms / 132.8 MiB）。旧版本删除/脱敏/自动展开的安全与兼容断言继续保留，仅把“超 30 分钟抢活 PID”更新为活 PID 永不抢。

> `files` 白名单不含 `test/`：通过 npm / github 依赖安装的副本只有运行时文件。升级后的自检请在仓库 clone（或本工作区）中运行。

## 已知限制（如实）

- **无回收站**；不回收 `attachments` 引用计数；
- **「删除全部已归档」按条独立执行**：这是单会话删除的批处理，不是事务；中途失败或手动停止不会回滚已删除的会话（删除本身不可逆），失败项会在结果里逐条列出并可单独重试。运行中的跳过、驻留的照删（驻留提示同单会话删除）；
- TEMP 清扫是内容归因：从未提及会话 id 的输出会留存；反过来，**其它会话的输出目录只要内容提及该 id 也会被整目录删除**（不区分归属，运行中的实时目录也一样）；
- **脱敏按原文匹配**：会话语料是 JSONL，敏感值中的引号、反斜杠、换行等会以 JSON 转义形态落盘，这类值用原文匹配不到（报告「无匹配」，但明文可能仍在）。含这类字符的凭据建议改用「前缀」方式（前缀只允许 `[A-Za-z0-9_-]`，不受转义影响）或直接轮换；
- **TEMP 清扫的单文件上限**：扫描时单个文件 >32MB 直接跳过且不计入 `budgetHit`；某目录若只有超限文件提及会话 id，该目录不会被清扫且报告无提示；
- **脱敏仍可能留下明文临时文件**：写回是同目录临时文件完整校验后原子替换（保留文件权限），不会原地截断；但若进程在写回期间被强杀，目录中仍可能留下含脱敏前明文的 `*.dsh-session-purge.bak` 或 `*.dsh-session-purge.tmp`，插件不会在下次启动时自动清理，请手动删除；成功/失败/回滚的清理路径均有测试。
- **脱敏资源上限、内存模型与 CPU 取舍**：默认单文件磁盘 64 MiB、解压/脱敏文本累计 256 MiB、单帧 32 MiB、单行 UTF-8 字节 8 MiB（`REDACT_MAX_LINE_BYTES`，原文与脱敏后文本分别计，跨帧拼装为同一行）、500000 帧；超限按文件以双语 413 拒绝且原文件不动（其它文件继续），因此超大日志或单行合法但 >8 MiB 的日志不再可能原地脱敏，需要先外部拆行/轮换或拆分。内存模型：行统计每条流最多保留一条尚未换行的行缓冲并受 8 MiB 硬上限约束（超限在 join/`JSON.parse` 前拒绝）；暂存每次 `writeFile` 严格 ≤1 MiB（单个更大压缩帧按 `Buffer.subarray` 切片追加，首片 `wx` 后 `a`，备份仍整份写一次）；峰值约为一整份压缩日志缓冲（回读前释放，≤64 MiB）加上单帧解压/脱敏缓冲与 ≤1 MiB 写入块，不再持有整份 `segments`/`after`/`written`。异步两遍逐帧校验会多解压/多哈希，CPU 与耗时高于旧同步版（换来事件循环让出和更低峰值内存）；合成基准（实现者报告，非真实 DSH 日志）显示 48 MiB 单行在旧版完成替换（约 2999.4 ms / 最大事件循环间隔 373 ms / 增量 RSS 约 509.2 MiB），新版直接 413 拒绝（约 677 ms / 60.3 ms / 157.2 MiB），紧贴 8 MiB 上限的单行可成功脱敏（约 396.7 ms / 63.5 ms / 132.8 MiB）。**真正非法的 UTF-8 字节**按原样保留，但单行字节统计与敏感值 watcher 按 `StringDecoder` 解码后的 U+FFFD 视图处理：大量 `0xFF` 等在计数时各占 U+FFFD 的 3 字节，可能比原始字节更早触及 8 MiB 单行上限；含字面 U+FFFD 的敏感值遇到真实非法字节可能保守拒绝（500），不会泄漏。同步 `zstdFrameStarts` 仅保留给单测，生产脱敏不调用同步 zstd。锁回收的 guard 原子发布依赖支持硬链接的文件系统；不支持时返回双语 500；PID 被无关活进程复用时安全拒绝直至手动清理；损坏 guard 返回 503 可重试/需手动清理；损坏锁仅在 5 秒新鲜窗口后回收。
- **级联运行预检的残余竞态**：预检与逐节点删除之间会话仍可能转入运行，此时会在中途 409（窗口远小于修复前；宿主没有跨树锁，无法完全消除，重试即可清掉剩余节点）；
- **legacy 非小写磁盘目录**：大小写敏感的文件系统上，若磁盘会话目录名不是规范小写（Harness 自己不会这样生成），大写/小写请求都可能定位不到该目录并报告「原本已不存在」；规范小写布局不受影响；
- 子代理默认不在面板列出（清理依赖主会话级联）；父会话已不存在的孤儿子代理（级联截断或旧版本删除残留）会以「孤儿子代理」标记列出、可单独删除，无 header 的孤儿以「仅磁盘日志」列出，二者都无法按父级级联；对话页的子代理家族条目是父日志的派生投影，删除后界面残留到重建（磁盘与记账已净）；
- 驻留会话删除后：宿主仍持代理对象则保守跳过，客户端提示"宿主仍驻留该会话，彻底消失需重启客户端"；幽灵行留到下次重启，重启后的首次面板加载会自动收尾（前提是该次删除已成功并写入 tombstone）；
- Electron 渲染缓存可能短期保留已渲染内容（推断，未端到端验证）；
- **自动展开/折叠依赖未文档化的聊天 DOM 契约，且 0.5.46 起只覆盖 Think 行与步骤分组头**：Think 行按 `data-state` 自动展开/折叠；工具调用卡片（`data-tool`、bash 样本 `data-sample`、程序调用 `data-program-call`，含 `cordis_define`、`cua` 等专用视图；`skill`/`present` 运行期本就没有宿主折叠控件）完全不参与：不点击、不追踪、不计归属，宿主或读者自行展开/收起不受影响；任何带 `data-tool`/`data-sample`/`data-program-call` 标记的节点（即使同时带 Think/分组标记）也会在收集与判定前被拒绝；`cordis_run`/`cordis_stop`/`cordis_undefine` 不可折叠卡片、`schedule_create` 非折叠卡片也不在范围。standard/compact「工作明细」模式下，运行中轮次的步骤分组头跟随活跃步骤（`data-shimmer`）自动展开、关闭后自动折叠（平铺模式与历史分组不触碰；整轮折叠仍由宿主负责）；组头展开后，组内运行中的 Think 行在点击屏障释放后逐个自动展开、结束后折叠，组内工具行不自动点击（仅含工具行的组只点组头）。宿主改版可能让它静默失效（不抛错、不影响面板其它功能）。开关关闭期间停止 DOM 观察与自动点击，但被动的 click/keydown/composition 监听保留，关闭期间的手动选择与组合状态在重新开启后仍被尊重；重试额度只统计实际派发的点击，并在成功展开后重置，使折叠最多仍有 3 次独立尝试。输入法组合期间全部自动点击暂缓到 `compositionend` 后的宏任务补扫。自动点击共享每 flow 一个 settle barrier 与全局串行点击门禁：以 `[data-chat-flow]` 列、`[data-conversation-scroll]` 滚动区与 `scrollend` 为触点，不支持 `scrollend` 的环境退化为 120 ms 一次性兜底；新挂载视图与冷加载空列首批行先等宿主滚动恢复（空加载列首批行到达时旧兜底作废，并从该提交重新计满 120 ms）；每次自动点击后停止本批并进入冷却，任一 flow 仍有 click 屏障时全局不再点击；迟到的宿主异步折叠提交（`aria-expanded=false`）若发生在冷却之后，从提交时刻另起屏障，冷却窗口内行内变更 requeue 后的 `closing` 归属在仍展开时保留：还有剩余重试额度，或最后一次折叠仍处于 1 秒同动作节流/确认窗；超过窗口后的惰性重评与已确认/历史/耗尽/断连条目会释放，不会把最后一次的迟到冷却误删或永久留在 `tracked`。普通流式追加仍即时展开，不改变手动滚动优先；偏好只在当前页面实例即时生效，同一浏览器多标签/多窗口之间未监听 `storage` 事件（其他标签需重载后同步；DSH Desktop 单窗口不受影响）；`ModelRetry`（`data-retry-row`，重试状态不是工具状态）、斜杠命令状态行、agent-team 命令行与自管理展开的 `workflow-run` 面板不属本功能范围，不触碰；
- 端到端验证：0.2.0-rc.2 真机验证三个路由与两个入口；0.2.1-rc.3 起为逐触点静态审计（2026-10-26）；0.2.2-rc.1（2026-11-09）复核宿主触点并实测 list 路由；0.2.2-rc.2（2026-11-12）复核 `sessionQuery`/`connection.fetch` 触点，重启后带认证 cookie 实测 `/api/session-purge/list` 200 与无效 delete body 400；0.2.2-rc.5（2026-12-04）对照安装副本源码逐触点复核；0.5.29 宿主加固于 2026-12-05 通过 14 项真机冒烟（真实 `$DSH_HOME` 日志帧解析、真实日志副本脱敏、临时 DSH home 上删除管线与运行中后代整树预检）；0.3.0-rc.1 于 2026-12-13 逐触点复核（`dshHomePath` 由 app-boot 提供、`sessionProjectionCache`/`sessionPersistence.list`/`storageDomain` 域形状、`agents.get().status` 运行期 getter、`api-session/removed`、`connection.fetch`、设置槽位与主题 token），并在运行的桌面端确认该入口出现在设置导航中；0.5.35 于 2026-12-15 在 0.3.0-rc.2 上真机确认：通用设置语言为中文时，设置导航「会话清理」与面板文案均为中文（此前因 locale 初始化时序显示为英文）；**面板内的真实删除/脱敏仍需手动点击验证一次**；0.5.36 的自动展开/折叠于 2026-12-19 对照安装版 0.3.0-rc.4 源码逐触点复核；随后用户在 0.3.0-rc.4 真机部署并反馈 standard 模式下步骤分组头未展开（0.5.37 已修复并将分组头纳入）；0.5.37 的分组头改动尚未真机验证；0.5.38 的焦点/IME 机制与 0.5.39 的实际 `lib/client.js` 运行时（contenteditable + CDP 原生 IME 组合、分组头预聚焦与恢复、专用工具行覆盖、removal-only 清理）于 2026-12-20 在本机 Edge 159.0.4402.72（headless/CDP）验证通过（运行时探针 15/15，脚本与输出见开发交接材料），但**尚未在真实 DSH 桌面输入框中人工做一次中文输入法端到端验收**。0.5.40 的切换会话贴底回归于 2026-12-20 在隔离临时 `DSH_HOME` 的真实 DSH Web Host 0.3.0-rc.4 + 完整前端（Edge 159.0.4402.72 headless/CDP，实际加载更新后的 `lib/client.js`）中用真实流式多工具轮次复现并验证：修复前切回运行中的长会话后 `data-chat-following-tail` 被移除、停在底部上方 74 px；修复后等待 `scrollend` 再展开运行行，随后每帧流式增长均重设 `scrollTop` 到新底部并保持贴底，`toBottom` 未出现；同一隔离环境中关闭开关的对照轮次亦保持贴底。未在实际桌面壳层的输入框内重新做中文输入法人工验收。0.5.41 复核在同样的隔离真实宿主中用新会话重跑真实流式工具轮次：切回后先等 `scrollend` 稳定（482/482）再展开运行中的 `pwsh`，宿主随即滚到新底 556/556，后续增长到 772/772、结束时 851/851，`tail=true` 且无「回到底部」按钮；冷加载 `loading → open` 的首次打开路径本轮由宿主源码审计与单元测试覆盖，未单独在真实模型轮次中触发。

- 0.5.42 的冷加载剩余等待窗口修复为纯客户端加固：新增运行时回归先在 0.5.41 上复现旧兜底提前放行首行点击，再验证旧回调失效、新等待从首批行起重计完整 120 ms、刷新后的流式追加不重置；本轮只做单测与静态确认，未单独在真实模型轮次或桌面壳层复现该窄窗口。

- 0.5.43 的停跟根因与修复在隔离真实宿主中验证：安装版 DSH Web Host 0.3.0-rc.4 + 完整前端（Edge 159.0.4402.72 headless/CDP，标准工作明细模式）由仅回环的脚本模型按 Anthropic Messages SSE 流式输出，不调用外部模型、不读取或复制用户凭据。六轮历史后的目标轮次依次产生运行中 Think、成功 `pwsh`、运行中 Think、参数校验失败的 `pwsh` Error，再继续最后一段长回答。开启自动展开的未修复 0.5.42 两次、0.5.41 一次均复现：插件自动折叠刚结束的 Think 行后，下一运行工具行到来时立即展开，宿主随即移除 `data-chat-following-tail`；0.5.42 两次的 `scrollTop` 停在 1713，内容底部最高到 1843，脱离底部约 3.55–3.96 秒，之后因后续折叠/滚动才恢复。修复候选连续三次运行全程保持贴底（目标轮次底部 1713 → 2418，最终 `gap=0`、`tail=true`），关闭开关的同样轮次也无停跟。新增单测在旧 0.5.42 上先红后绿。真实复现使用脚本模型和 headless Edge，不是对真实模型或 Electron 原生窗口的逐帧人工验收；用户报告的实际桌面窗口经重载到 0.5.42 并点击“回到底部”后恢复了后续新行跟随。

- 0.5.44 宿主修复验证：宿主定向测试 88/88；另用 4 轮 × 16 个真实 Node 进程同时回收同一陈旧锁的生产默认 IO 路径，每轮恰 1 个赢家、15 个 409、其余锁文件字节与赢家新锁一致且释锁后无 guard 残留。对 8.59 MiB 解压输出 / 128 帧合成日志实测新实现峰值 RSS 增量 78.9 MiB（旧同步实现 158.5 MiB）、最大定时器间隔 6.0 ms（旧 73.9 ms）、墙钟 484.5 ms（旧 145.6 ms）、CPU 673 ms（旧 204 ms）：换来了事件循环让出与更低峰值，但 CPU/耗时增加。以上为 Node 合成基准与跨进程探针，未做真实桌面窗口脱敏验收。

- 0.5.45 客户端重构验证：`lib/client.js` 的自动展开运行时重写为每 flow settle barrier 与串行调度，原有 45 条客户端测试保留并全过、新增 3 条全过；将新串行回归放回未修改的旧 0.5.43 客户端时按预期失败（首行展开后第二行立即被点：`actual: 1, expected: 0`）。另将旧单指针 `clickBarrier` 的中间版本还原后运行多 flow 重叠回归，先复现“A 迟到提交先释放却提前打开全局门禁”（`actual: 1, expected: 0`），改由 `barriers` 事实推导门禁后通过。该轮为无头 Node 假 DOM 回归、代码审查与跨进程脱敏探针，**未重新做真实 DSH 模型流式轮次、Edge IME/滚动探针或桌面壳层人工验收**；宿主依赖的聊天 DOM 触点仍未文档化，后续宿主升级仍需要真实页面烟测。

- 0.5.46 收敛验证：`npm run verify` 通过 138/138（宿主 88、客户端 50），self-check 52 项。删除 1 条旧工具专用手动接管用例（关键断言并入只覆盖 Think 行的运行时测试），新增 3 条独立回归块：① 组头先展开、组内运行中的 Think 行在 click 屏障释放后逐个展开且工具行不被点击；② 首次折叠冷却窗口内行内变更触发节流重评后 `closing` 归属仍在，宿主迟到的 `aria-expanded=false` 提交会建立新的冷却屏障并让下一 Think 行与组头等待，收尾边界段再等 1 秒重评确认重试耗尽后释放（0 点击、`tracked` 归零）；③ 前两次折叠被忽略、第 3 次（最后一次）折叠点击后在 120 ms 冷却窗内插入行内变更 requeue，释放冷却时仍在 1 秒同动作窗口内故保留 `closing`，宿主迟到的提交新起 120 ms 冷却并让下一 Think/组头冷却期 0 点击、释放后逐个展开。改写后的混合 DOM 回归覆盖 `data-tool`/`data-sample`/`data-program-call` 各形态以及 Think+工具标记、带工具标记的伪分组（运行中/结算后 0 点击、0 预聚焦、不入 `tracked`，手动点击伪重叠节点不触发插件接管），同时插件拥有的 Think 行与活跃组头仍正常展开/折叠。本轮只做无头单测、源码审查与 `git diff --check`；**未做真实 DSH 模型流式轮次、Edge IME/滚动探针或桌面壳层人工验收**，宿主聊天 DOM 触点仍未文档化，升级后仍需真实页面烟测。

- 0.5.47 宿主脱敏修复验证：`npm run verify` 通过 **155/155**（宿主 105、客户端 50），self-check 52 项。新增 17 条宿主回归（`test/purge.test.mjs` 2786 起；边界以注入的低阈值验证：行长 128/256/384 字节、`maxOutputBytes: 100`、`writeChunkBytes: 32`，未实际构造 8 MiB 单行或 256 MiB 日志）：单行 8 MiB 常量导出；仅跨帧敏感值无逐帧替换仍双语 500 且无写入、正常无命中不变；跨帧超长行 join/解析前 413、脱敏增长超限 413 且隔离；恰达所设行长上限的多字节/转义/等长掩码行接受、无尾换行末行 EOF 检查、按 UTF-8 字节一字节超限拒绝；大压缩帧暂存每次写入 ≤所设 `writeChunkBytes`；恰达累计输出上限后跟空 zstd 帧仍接受并保留帧、多字节一字节超限拒绝、非空 1 字节尾帧仍拒绝；跨帧多字节敏感值 500、无命中不虚增行、128 字节上限等长替换无损、真实增长超限仍 413、畸形字节原样保留且合法游程仍替换；RFC 3629 `utf8SequenceLength` 表驱动。另引用实现者报告的合成基准（非真实 DSH 日志，本轮未复跑）：48 MiB 单行旧版约 2999.4 ms / 373 ms / 509.2 MiB，新版直接 413 约 677 ms / 60.3 ms / 157.2 MiB；8 MiB 上限内单行约 396.7 ms / 63.5 ms / 132.8 MiB。本轮只做无头 Node 单测、源码审查与 `git diff --check`；**未做真实 DSH 模型流式 E2E、桌面壳层人工验收或真实日志性能验收**；合法但 >8 MiB 单行会被双语 413 拒绝而非删除，真正畸形字节保留但行计数/watcher 按 U+FFFD 视图（见已知限制）。

变更历史见 [CHANGELOG.md](CHANGELOG.md)（自 0.3.4 起记录）。
