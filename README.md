# dsh-session-purge

[![self-check](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml/badge.svg?branch=main)](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml)

[English](README.en.md) | 简体中文

> [!IMPORTANT]
> 社区第三方插件，与 DeepSeek 官方无隶属关系；触点均为 Harness 内部实现面（非文档化 API）。
> 兼容基线：`@deepseek-ai/dsh-desktop` **0.3.0-rc.1**（Windows x64，stable 渠道；0.2.1-rc.3/rc.5 于 2026-10-26/30 逐触点审计；0.2.2-rc.2 于 2026-11-12 复核；0.2.2-rc.5 于 2026-12-04 逐触点复核；0.3.0-rc.1 于 2026-12-13 逐触点复核 `dshHomePath`/`sessionQuery`/`sessions`/`sessionProjectionCache`/`sessionPersistence`/`storageDomain`/`workspaceRegistry`/`agents`/`connection.fetch`/`api-session/removed`/客户端槽位与主题 token，未发现破坏性漂移；0.3.0-rc.4 于 2026-12-19 逐触点复核客户端聊天 DOM 的自动展开/折叠触点（`ReasoningRow` 的 `data-variant="think"`/`data-state`/`data-expanded`、`DisclosureRow` 的 `[data-disclosure-row][role="button"][aria-expanded]` 与前导 `button[aria-expanded]`、`ToolRow`/bash 样本/`QuestionToolRow` 的 `data-inspect-scope`+`data-variant`+`data-state`、`ProgramCallRow` 的 `data-program-call`+`data-state`）、步骤分组头（`ChatGroupSeat.tsx` 的 `[data-step-process]`/`data-group-expanded-mode`/`button[data-process-activity][aria-expanded]` 与 `TextShimmer.tsx` 的 `data-shimmer`；2026-12-19 一并复核）；真机验证记录见「已知限制」末条）。nightly/alpha 更新可能**静默破坏兼容**——升级 DSH 后先运行 `npm test`（应 **118/118**）。

> [!WARNING]
> **删除即永久，无回收站**；脱敏只改写本地日志文件，**不能替代密钥轮换**。

管理 DeepSeek Harness 会话数据的两个操作：

- **永久删除**：磁盘日志 + 投影缓存 + 工作区记账 + 工具输出临时文件，级联清除全部子代理会话；
- **原地脱敏**：把敏感值（完整值/前缀）掩码写入会话 zstd 日志，保留历史，帧结构不变。

## 入口

| 入口 | 位置 |
|---|---|
| 设置 → **会话清理**（底部「对话显示」块） | 「运行中自动展开思考与工具调用，完成后自动折叠」开关（默认开启）；自动展开/折叠的范围（含步骤分组头）、关闭方式与已核实的内部 DOM 触点见「对话显示：自动展开与折叠」 |
| 设置 → **会话清理** | 按工作区分组的会话列表，组头默认全部收起（搜索时自动展开）；单会话删除（同一位置点击两次确认；Esc、10 秒超时，或点击其它按钮/空白处撤防）、脱敏对话框、「删除工作区」（组头固定位置两次点击；成员运行中整体 409 拒绝；部分失败保留工作区并逐条报告）、「删除全部已归档」（列表上方独立操作条；范围=面板数据集中全部带「已归档」标记的会话，不受搜索与「仅缓存记账」筛选影响；两击确认、逐条调用单会话删除路由、运行中的跳过、驻留的照删、可中途停止；结果按已删除/原本已不存在/未处理/跳过/失败逐项报告）、搜索与"仅缓存记账"筛选；无 header 的纯磁盘目录也会列出（标记「仅磁盘日志」），父会话已不存在的孤儿子代理以「孤儿子代理」标记列出。上次删除后残留的缓存记账会在下次打开面板时自动收尾，不再需要第二次手动删除 |

面板顶部有「会话清理」标题、单行说明与分隔线。状态颜色：红=删除/armed，蓝=运行中，琥珀=仅缓存/仅磁盘残留，灰=归档/驻留/元信息。会话行操作区提供独立的「复制 ID」按钮（成功后原地显示「已复制」），删除按钮固定在最右。工具栏只保留视图、搜索与刷新控件；列表上方的批量操作条首行显示「全部已归档 N 个会话 · 大小」（N 含运行中，大小只计可删会话，0 时不显示），右侧「删除全部已归档（M）」的 M 是本次可删个数。第一次点击后操作条转红、首行变为删除预览（个数与大小），按钮变为「确认删除 M 个 · X MB」并固化该范围，第二次才执行；与行删除、工作区删除共用撤防规则且同一时刻只有一处布防。执行时逐条走单会话删除路由、同一时刻仅一个请求在途，按钮显示「删除中 i/n」，再次点击在当前请求完成后停止；运行中的跳过，驻留的照删。全部已归档都在运行时按钮显示「暂无可删除」并禁用、次行以警示色提示；没有已归档会话时操作条隐藏（已布防的快照除外：刷新后仍可见可点）。删除结果以底部居中固定通知显示（释放字节、级联数与深度截断、临时清扫摘要与预算上限、驻留与延迟收尾提示；批量删除另列出原本已不存在、未处理、跳过与失败的会话及原因），不参与列表布局、不会推动滚动位置，可点 × 或按 Esc 关闭，15 秒后自动消失；脱敏完成视图列出帧数与替换数。脱敏对话框配色全部取宿主主题 token，跟随深浅色；请求等待期间可点「取消等待」放弃客户端等待（宿主可能仍在后台执行，随后需刷新列表确认结果）。

## 语言

设置导航项、面板与脱敏对话框跟随 DSH 客户端 `locale` 服务的当前语言。客户端插件声明 `locale` 依赖，只在宿主提供该服务后才注册（不会在桌面端异步读取语言前误用静态入口的 `<html lang="en">`），并在整个插件生命周期订阅语言变化：中文文案保持原样，英文界面使用内置英文词典（静态文案、全部摘要句与宿主错误均已覆盖），切换语言后设置导航标签、已打开的面板与对话框都会更新。仅在无法访问 `locale` 服务的退化环境回退 `<html lang>` 与浏览器语言。宿主错误响应同时提供中文 `reason` 与英文 `reasonEn`，脱敏单文件条目另带 `errorEn`/`noteEn`，客户端按当前语言选用；旧宿主缺少这些字段时回退中文原文。

## 对话显示：自动展开与折叠

设置 → **会话清理** 面板底部的第二个块「对话显示」（位于「重置页面 UI 布局」块之后）提供开关「运行中自动展开思考与工具调用，完成后自动折叠」，**默认开启**。开关持久化在 `localStorage['dsh.session-purge.auto-disclosure']`（值为 `'1'`/`'0'`；缺失或非法值视为开），切换立即生效、无需重载：关闭后立即停止 DOM 观察与一切自动点击，已展开的行/分组保持现状；被动的 `click`/`keydown`/`composition` 监听仍保留（只记录你的手动接管与输入法组合状态，不触发任何点击）；重新开启会按当前运行状态扫描一次；关闭期间已经结束的行/分组保持现状，不再自动折叠。关闭方式：在「对话显示」里取消勾选；或在控制台执行 `localStorage.setItem('dsh.session-purge.auto-disclosure','0')` 后重载页面；删除该键则恢复默认开启。

- 开启时，聊天视图里处于进行中状态（`data-state` 为 `preparing`/`running`）的可折叠 Think 行与工具调用卡片出现后自动展开；页面加载或切回会话时，新挂载的聊天视图会先等宿主恢复滚动位置并稳定（监听外层滚动区的 `scrollend`，不滚动时用 120 ms 一次性兜底），再展开其中已在运行的行，避免插件点击与宿主恢复/校正滚动竞争导致外层停止贴底跟随。冷加载会话可能先挂载只有加载提示的空列，稍后才在同一列首次打开并恢复滚动；此时首批出现的行也会重新进入等待，视图展示过行之后的正常流式追加仍在微任务内立即展开。若插件刚自动折叠了一行，宿主尚在提交收起并补偿阅读位置，则同一 `[data-chat-flow]` 的其它自动点击会暂缓，直到所属滚动区的 `scrollend` 或同一个 120 ms 一次性兜底；等待期间新到的运行行保留在待处理集合，不重置已启动的计时，避免连续“收起 → 展开”交接让宿主脱离贴底。状态离开进行中（`ok`/`error`/`stopped`）后自动折叠。工具行统一按根属性识别：通用 `ToolRow`、`QuestionToolRow`（前导按钮）、`SkillRow`、`PresentRow`、`CordisDefineRow`、`CuaActionRow`（`cua` 动作）为 `[data-tool][data-state]`，独立 `bash-sample` 为 `[data-sample][data-state]`，`ProgramCallRow` 为 `[data-program-call][data-state]`。其中宿主在运行期就提供折叠控件的是 `cordis_define`（已有源码/输出时）与 `cua`（已有参数/输出时），它们现在会立即自动展开；`skill`/`present` 在准备/运行期本身不渲染 DisclosureRow 折叠控件，只在结算后才有，插件不会对无控件的行做任何事；`cordis_run`/`cordis_stop`/`cordis_undefine` 卡片始终不可折叠、`schedule_create` 不是折叠卡片，均自动跳过。
- **步骤分组头（standard/compact「工作明细」模式）**：运行中轮次的步骤分组头活跃时（头部标题的 `TextShimmer` 带 `data-shimmer`）自动展开，活跃信号消失（分组关闭、`data-shimmer` 与装饰子树被移除）后自动折叠；仅折叠由本插件展开且未被手动点击/按键接管的分组。平铺模式（根带 `data-group-expanded-mode`，头部隐藏）跳过；已关闭的历史分组与整轮 `TurnProcessNodeView` 不触碰。分组头展开后，组内运行中的 Think 行/工具卡片照常自动展开、结束后折叠。只有分组头会在点击前用 `focus({ preventScroll: true })` 预置焦点：宿主分组头 handler 会同步 `focus()`，预置后该次 focus 不滚动聊天视图；普通 DisclosureRow 控件宿主并不聚焦，插件也不再预聚焦，仅在点击确实移走焦点时以 `preventScroll` 恢复（无有效焦点前驱则 `blur()`）。
- **输入法组合期间暂缓**：插件在 `document` 捕获阶段跟踪 `compositionstart`/`compositionend`；正在组合时所有自动点击（行展开/折叠、分组头）一律暂缓且不消耗重试额度，`compositionend` 之后再等一个宏任务补扫（让输入框/编辑器的 `compositionend` 处理器先结束）再执行，不轮询、不打断选词。普通行点击不移动焦点，分组头在非组合时才会短暂预聚焦并恢复，因此自动展开/折叠不会结束进行中的 IME 组合。
- **手动操作优先**：只折叠由本插件自动展开、且此后未被你手动操作过的行/分组。只有真正激活该行/分组的 DisclosureRow 控件——点击行控件/前导按钮/步骤分组头，或对控件按 Enter/Space——才算接管；点击摘要里的文件链接、问答行的「打开面板」按钮等会 `stopPropagation` 或位于控件之外的子控件不会误记。已完成的历史行与已关闭的历史分组一律不触碰。键盘焦点位于已展开内容内部时，自动折叠会跳过并把该行/分组交还给你，避免卸载或隐藏当前焦点；开关关闭期间的手动点击/按键仍会被记住，重新开启后继续优先。
- **触点是 DSH 客户端内部 DOM 契约，不是文档化 API**；以下于 **2026-12-19–20** 对照安装版 **0.3.0-rc.4** 源码逐触点核实：`ReasoningRow`（`data-variant="think"`、`data-state="running"|"ok"`、`data-expanded`）、`DisclosureRow` 共享原语（`[data-disclosure-row][role="button"][aria-expanded]`；无 `expandOnRowClick` 时为 `[data-disclosure-row]` 内的前导 `button[aria-expanded]`；`onClick`/`onKeyDown` 只在其自身或内部控件激活时切换）、`ToolRow`/`QuestionToolRow`/`SkillRow`/`PresentRow`/`CordisDefineRow`/`CuaActionRow`（`data-tool` + `data-state`）、`bash-sample`（`data-sample` + `data-variant` + `data-state`）、`ProgramCallRow`（`data-program-call` + `data-state`）、步骤分组头 `ChatGroupSeat`（根 `[data-step-process][data-chat-group-key]`、平铺标记 `data-group-expanded-mode`、头部 `button[data-process-activity][aria-expanded]`，`onClick` 先 `focus()` 再 `toggle()`）与 `TextShimmer`（活跃时外层 span 的 `data-shimmer`）；`ToolRowState` 取值为 `preparing`/`running`/`ok`/`error`/`stopped`。宿主后续改版可能让该功能静默不生效（找不到控件或属性缺失时直接跳过、绝不抛错），不影响面板其它功能。
- 实现细节：`MutationObserver` 只订阅 `data-state`、`data-expanded`、`aria-expanded`、`data-shimmer`、`data-group-expanded-mode` 五个属性和 `childList`（`subtree`），按 mutation 记录增量处理、微任务合并，新增节点只在其子树内查询（`childList` 记录还会按 `record.target.closest(...)` 把父级候选入队，覆盖装饰节点被移除的 removedNodes 场景）；仅在启动/重新开启时做一次全量扫描。新挂载的聊天视图（新增的 `[data-chat-flow]` 列，排除分组内的 `data-step-process-content` 同名节点）会暂停自动点击，直到所属 `[data-conversation-scroll]` 的 `scrollend` 触发或 120 ms 兜底到期；等待期间收集的待处理行在放行后统一评估。已挂载但尚未展示过可评估行的列（例如加载占位中）在首批行出现时也会重新等待；展示了行之后，后续流式追加不再等待。插件自己展开的行结算后，以宿主实际提交的 `aria-expanded=false` 认定自动折叠完成（包括 React 稍后提交的 `aria` 变化），并立刻对该外层 flow 启动同一种一次性等待；等待期间新到的行照常入队但不点击，同一微任务里排在折叠后的其它候选退回 `pending`。本滚动区的 `scrollend` 或 120 ms 兜底释放后统一评估；过期回调无效。连续切换视图会释放旧监听与定时器，触发新一轮等待时也会释放未到期的旧等待；关闭开关或 dispose 同样清理。`removedNodes` 中的断连候选（含整棵被卸载的包装子树）会立即从 `tracked`/待处理集合释放，不必等下一次 flush。`tracked` 强引用只保留正在运行或尚需收尾的行/分组，历史行不建条目，成功折叠、稳定后无需动作或被移除时释放；`trackedCount` 仅作为测试用只读计数暴露在 `__internals`。同一元素（行或分组头）同一动作 1 秒内不重试；只有实际派发的点击才计数，成功展开后重置额度，使折叠仍有独立的至多 3 次尝试；dispose/开关清理会取消未执行的补扫。`preparing` 阶段没有折叠控件的工具行会在控件出现（`aria-expanded` 生成）后展开。分组头展开后会把组内符合行/分组选择器的节点再次入队评估。完成后整轮的折叠仍由宿主 `TurnProcessNodeView` 负责，本插件不处理；平铺模式（`data-group-expanded-mode` 存在）与历史分组（无 `data-shimmer`）不触碰。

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

摘要（完整校验/回滚规则见 [docs/semantics.md](docs/semantics.md)）：逐帧解压 → 替换 → 逐帧重压缩，帧数与行结构不变；所有完整值与前缀规则在**单遍**内匹配（长值优先，后续规则不会改写已插入的掩码，相同掩码的命中数累加）；改写先写入同目录临时文件并完整校验，再原子替换原日志（保留文件权限）；写回前落备份，替换后再读回校验，失败恢复原文件或保持原文件不动，**成功即删备份**；`secrets`（完整值，掩码保留前 4 位与长度）与 `prefixes`（保留前缀、清除其后连续字母数字）两档；仅"运行中"拒绝（409），对界面中打开的会话给警告但不阻断。同一会话的脱敏请求互斥：已有请求在途时新请求返回 409（含英文提示），成功或失败后都会释放锁；陈旧锁（持有进程已退出或超过 30 分钟）自动回收。

## 目录结构与接口

完整目录树与四个路由的请求/响应字段见 [docs/semantics.md](docs/semantics.md)。四个路由注册在 `ctx.connection.fetch`，由 DSH 统一执行 Host/Origin 校验与 Peer 认证，只允许 owner Peer 调用；插件不维护自己的 loopback/Origin 判断。

## 安装（会修改 DSH profile）

克隆或下载本仓库（无 npm 依赖），然后**二选一**：把 `dsh-session-purge` 放入 profile 的 bundles 列表，或在目标 profile 的 `cordis.patch.yml` 中 `insert` 一行 `name: 'dsh-session-purge'`。二者都做会加载两次。

> 0.5.22 起宿主路由注册在 `ctx.connection.fetch`；0.5.23 的延迟残留自动收尾、0.5.29 的宿主加固与 0.5.30 的标题/尺寸来源、TEMP 清扫内容缓存与 tombstone 迁移也在宿主半。**含宿主半改动的版本**更新已安装副本后需要重启客户端一次（HMR 只会重载插件行/客户端 bundle，不会替换已经注册的旧 `/_dsh/...` 路由，也不会重建插件实例，自动收尾的进程栅栏依赖新实例）；**纯客户端版本**（0.5.27/0.5.28）只需重载页面以加载新 bundle。

## 测试

GitHub Actions 在**任意分支的 push** 与 **pull request** 上自动运行自检（Ubuntu + Windows × Node 24）：语法检查、包表面/元数据/文档一致性自检、完整运行时测试与 `npm pack --dry-run`；徽章见页首。

本地等价命令（仓库 clone，Node ≥ 24.9）：

```bash
npm run verify   # check + self-check + test
```

当前 **118/118**（Node 24.21.0；0.5.43 新增客户端运行时回归：模拟宿主在 `click()` 返回后异步提交 `aria-expanded=false`，确认插件观察到自己拥有的折叠完成后启动 120 ms/`scrollend` 一次性等待，期间下一运行行与后续追加均不点击也不重置计时，只认真实所属滚动区的 `scrollend` 且过期兜底失效；同步提交路径也验证同一轮扫描中排在折叠后的运行行会退回待处理、等滚动区稳定后再展开。0.5.42 用例覆盖空加载列初始等待尚未到期时首批行到达：旧计时器作废且旧回调失效、从首批行重计完整 120 ms、非行加载更新不重置、刷新后的后续流式追加复用同一计时；脱敏用例在无 zstd 的运行时跳过，但 DSH 0.2.2 基线要求 Node ≥ 24.9）。`test/purge.test.mjs` 覆盖宿主删除/脱敏流水线，含 0.5.33 用例（单遍替换与掩码碰撞计数、临时文件校验后原子替换、重命名失败保留原文件、替换后读回失败回滚、清扫预算写入 `tempSweepTotal`）、0.5.34 用例（宿主英文 `reasonEn`/`errorEn`/`noteEn`、并发脱敏 409 与进程内/文件锁、陈旧锁回收）与 0.5.29/0.5.30 用例（级联/工作区运行中预检、TEMP 清扫删除失败计数——`sweepTempOutputs` 与 `purgeTree` 两条路径、tombstone 读失败不覆盖与大写归一、标题优先来源、持久化快照尺寸、无 `status` 的 agent 视为运行中、清扫内容缓存、tombstone 旧路径迁移、路由大小写归一），`test/client.test.mjs` 覆盖客户端 bundle 契约、纯函数与最小假 DOM 上的运行时（无渲染器、无真实浏览器），含已归档批量删除的全量范围（搜索/筛选不缩小）、操作条文案矩阵、格式化/对话框辅助函数、临时清扫摘要、顺序执行/请求间停止与摘要、驻留会话删除提示、缺省时间与工作区隐藏运行成员、英文文案与词典覆盖率、0.5.35 的 locale 生命周期回归（依赖声明、服务语言优先于静态 `<html lang>`、导航标签与插件级订阅随语言切换并正确释放）、0.5.36–0.5.37 的自动展开/折叠用例（决策纯函数矩阵：进行中→展开、结束后仅折叠由插件展开且未被触碰的行、手动操作优先、历史行不动、幂等与重试上限；偏好读写；`apply` 注册形状、无 DOM 时 `ctx.effect` 清理；最小假 DOM 上的运行时：初始扫描、焦点恢复、手动点击后不折叠、开关即时生效、释放后停止、每行重试上限、步骤分组头 `data-shimmer` 映射与平铺跳过、removedNodes 入队、后挂载活跃分组及组内运行行被评估、历史分组不动；「会话清理」面板树中「对话显示」块位于「重置页面 UI 布局」之后且 checkbox 默认勾选）。0.5.39 新增用例（客户端 30→38，总 103→111）：仅步骤分组头预聚焦并模拟 Chromium 的 `preventScroll` 不滚动语义；专用工具行 `skill`/`present`/`cordis_define`/`cua`/bash 样本/通用 ToolRow 的 `[data-tool]`/`[data-sample]` 覆盖与不可折叠、非工具行跳过；IME 组合期间暂缓全部自动点击、`compositionend` 后宏任务补扫、关闭/重开期间的组合状态保留；关闭开关期间的手动折叠/重开/新建行在重新开启后保持优先；键盘焦点在展开内容内时跳过折叠；只有真实控件激活（点击/Enter/Space）才算手动接管，摘要点击、停止传播的子按钮/链接不误记；removal-only 立即释放整棵子树以及历史行不建 `tracked` 条目、折叠完成后释放；未派发点击不扣重试额度、展开成功重置额度使折叠仍有独立预算；checkbox 真实 `onChange` → 偏好 setter → watcher → 运行时即时启停。0.5.40 新增用例（客户端 38→40，总 111→113）：新挂载（`[data-chat-flow]` 列连同运行行一次插入）与启动时已存在的聊天视图先保持待处理行，忽略其它目标的 `scrollend`，真正 `scrollend` 到达或 120 ms 兜底到期后才展开，并清理监听与定时器、过期兜底回调不再点击；已稳定视图的后续行仍即时展开；分组内带 `data-step-process-content` 的同名节点不触发等待；关闭开关、重新启用与 dispose 取消等待且不误点。0.5.41 新增用例（客户端 40→43，总 113→116）：等待期间陆续追加的行受同一等待保护；连续切换时旧监听/定时器释放、旧回调无效，新视图自己的 `scrollend` 后才展开；无滚动区不误听父节点并只靠 120 ms 兜底；列先以加载占位挂载、稍后在同一列首次出现运行行时重新等待，展示过行后后续追加即时处理。

> `files` 白名单不含 `test/`：通过 npm / github 依赖安装的副本只有运行时文件。升级后的自检请在仓库 clone（或本工作区）中运行。

## 已知限制（如实）

- **无回收站**；不回收 `attachments` 引用计数；
- **「删除全部已归档」按条独立执行**：这是单会话删除的批处理，不是事务；中途失败或手动停止不会回滚已删除的会话（删除本身不可逆），失败项会在结果里逐条列出并可单独重试。运行中的跳过、驻留的照删（驻留提示同单会话删除）；
- TEMP 清扫是内容归因：从未提及会话 id 的输出会留存；反过来，**其它会话的输出目录只要内容提及该 id 也会被整目录删除**（不区分归属，运行中的实时目录也一样）；
- **脱敏按原文匹配**：会话语料是 JSONL，敏感值中的引号、反斜杠、换行等会以 JSON 转义形态落盘，这类值用原文匹配不到（报告「无匹配」，但明文可能仍在）。含这类字符的凭据建议改用「前缀」方式（前缀只允许 `[A-Za-z0-9_-]`，不受转义影响）或直接轮换；
- **TEMP 清扫的单文件上限**：扫描时单个文件 >32MB 直接跳过且不计入 `budgetHit`；某目录若只有超限文件提及会话 id，该目录不会被清扫且报告无提示；
- **脱敏仍可能留下明文临时文件**：写回已改为「同目录临时文件校验后原子替换」（保留文件权限），不再有原地覆盖造成的截断窗口；但若进程在写回期间被强杀，目录中仍可能留下含脱敏前明文的 `*.dsh-session-purge.bak` 或 `*.dsh-session-purge.tmp`，插件不会在下次启动时自动清理，请手动删除；并发脱敏已加锁：同一会话的第二个请求返回 409，成功/失败都会释放；持锁进程已退出或锁超过 30 分钟的陈旧锁可回收；
- **删除当前正查看的会话宿主不拦**（无窗口守卫），其后界面表现未经端到端验证；
- **级联运行预检的残余竞态**：预检与逐节点删除之间会话仍可能转入运行，此时会在中途 409（窗口远小于修复前；宿主没有跨树锁，无法完全消除，重试即可清掉剩余节点）；
- **legacy 非小写磁盘目录**：大小写敏感的文件系统上，若磁盘会话目录名不是规范小写（Harness 自己不会这样生成），大写/小写请求都可能定位不到该目录并报告「原本已不存在」；规范小写布局不受影响；
- 子代理默认不在面板列出（清理依赖主会话级联）；父会话已不存在的孤儿子代理（级联截断或旧版本删除残留）会以「孤儿子代理」标记列出、可单独删除，无 header 的孤儿以「仅磁盘日志」列出，二者都无法按父级级联；对话页的子代理家族条目是父日志的派生投影，删除后界面残留到重建（磁盘与记账已净）；
- 驻留会话删除后：宿主仍持代理对象则保守跳过，客户端提示"宿主仍驻留该会话，彻底消失需重启客户端"；幽灵行留到下次重启，重启后的首次面板加载会自动收尾（前提是该次删除已成功并写入 tombstone）；
- Electron 渲染缓存可能短期保留已渲染内容（推断，未端到端验证）；
- **自动展开/折叠依赖未文档化的聊天 DOM 契约**：Think 行与可折叠工具调用卡片按状态自动展开/折叠（含 `cordis_define`、`cua` 等专用视图；`skill`/`present` 仅在结算后宿主才渲染折叠控件，运行期无控件故不自动展开；`cordis_run`/`cordis_stop`/`cordis_undefine` 始终不可折叠、`schedule_create` 非折叠卡片）；standard/compact「工作明细」模式下，运行中轮次的步骤分组头会跟随活跃步骤（`data-shimmer`）自动展开、关闭后自动折叠（平铺模式与历史分组不触碰；整轮折叠仍由宿主自己负责）；宿主改版可能让它静默失效（不抛错、不影响面板其它功能）；`preparing` 阶段没有折叠控件的工具行会在控件出现后展开；开关关闭期间停止 DOM 观察与自动点击，但被动的 click/keydown/composition 监听保留，关闭期间的手动选择与组合状态在重新开启后仍被尊重；重试额度只统计实际派发的点击，并在成功展开后重置，使折叠最多仍有 3 次独立尝试；输入法组合期间全部自动点击暂缓到 `compositionend` 后的宏任务补扫；新挂载视图的等待以 `[data-chat-flow]` 列、`[data-conversation-scroll]` 滚动区与 `scrollend` 为触点，不支持 `scrollend` 的环境退化为 120 ms 一次性兜底，在新视图挂载、尚未展示过首批可评估行时，以及插件刚自动折叠自己展开的行后暂停（空加载列的首批行到达时旧兜底作废，并从该提交重新计满 120 ms；折叠后的等待从观察到宿主提交收起时启动，等待期间新到的行不重置计时）；普通流式追加仍即时展开，不改变手动滚动优先；偏好只在当前页面实例即时生效，同一浏览器多标签/多窗口之间未监听 `storage` 事件（其他标签需重载后同步；DSH Desktop 单窗口不受影响）；`ModelRetry`（`data-retry-row`，重试状态不是工具状态）、斜杠命令状态行、agent-team 命令行与自管理展开的 `workflow-run` 面板不属本功能范围，不触碰；
- 端到端验证：0.2.0-rc.2 真机验证三个路由与两个入口；0.2.1-rc.3 起为逐触点静态审计（2026-10-26）；0.2.2-rc.1（2026-11-09）复核宿主触点并实测 list 路由；0.2.2-rc.2（2026-11-12）复核 `sessionQuery`/`connection.fetch` 触点，重启后带认证 cookie 实测 `/api/session-purge/list` 200 与无效 delete body 400；0.2.2-rc.5（2026-12-04）对照安装副本源码逐触点复核；0.5.29 宿主加固于 2026-12-05 通过 14 项真机冒烟（真实 `$DSH_HOME` 日志帧解析、真实日志副本脱敏、临时 DSH home 上删除管线与运行中后代整树预检）；0.3.0-rc.1 于 2026-12-13 逐触点复核（`dshHomePath` 由 app-boot 提供、`sessionProjectionCache`/`sessionPersistence.list`/`storageDomain` 域形状、`agents.get().status` 运行期 getter、`api-session/removed`、`connection.fetch`、设置槽位与主题 token），并在运行的桌面端确认该入口出现在设置导航中；0.5.35 于 2026-12-15 在 0.3.0-rc.2 上真机确认：通用设置语言为中文时，设置导航「会话清理」与面板文案均为中文（此前因 locale 初始化时序显示为英文）；**面板内的真实删除/脱敏仍需手动点击验证一次**；0.5.36 的自动展开/折叠于 2026-12-19 对照安装版 0.3.0-rc.4 源码逐触点复核；随后用户在 0.3.0-rc.4 真机部署并反馈 standard 模式下步骤分组头未展开（0.5.37 已修复并将分组头纳入）；0.5.37 的分组头改动尚未真机验证；0.5.38 的焦点/IME 机制与 0.5.39 的实际 `lib/client.js` 运行时（contenteditable + CDP 原生 IME 组合、分组头预聚焦与恢复、专用工具行覆盖、removal-only 清理）于 2026-12-20 在本机 Edge 159.0.4402.72（headless/CDP）验证通过（运行时探针 15/15，脚本与输出见开发交接材料），但**尚未在真实 DSH 桌面输入框中人工做一次中文输入法端到端验收**。0.5.40 的切换会话贴底回归于 2026-12-20 在隔离临时 `DSH_HOME` 的真实 DSH Web Host 0.3.0-rc.4 + 完整前端（Edge 159.0.4402.72 headless/CDP，实际加载更新后的 `lib/client.js`）中用真实流式多工具轮次复现并验证：修复前切回运行中的长会话后 `data-chat-following-tail` 被移除、停在底部上方 74 px；修复后等待 `scrollend` 再展开运行行，随后每帧流式增长均重设 `scrollTop` 到新底部并保持贴底，`toBottom` 未出现；同一隔离环境中关闭开关的对照轮次亦保持贴底。未在实际桌面壳层的输入框内重新做中文输入法人工验收。0.5.41 复核在同样的隔离真实宿主中用新会话重跑真实流式工具轮次：切回后先等 `scrollend` 稳定（482/482）再展开运行中的 `pwsh`，宿主随即滚到新底 556/556，后续增长到 772/772、结束时 851/851，`tail=true` 且无「回到底部」按钮；冷加载 `loading → open` 的首次打开路径本轮由宿主源码审计与单元测试覆盖，未单独在真实模型轮次中触发。

- 0.5.42 的冷加载剩余等待窗口修复为纯客户端加固：新增运行时回归先在 0.5.41 上复现旧兜底提前放行首行点击，再验证旧回调失效、新等待从首批行起重计完整 120 ms、刷新后的流式追加不重置；本轮只做单测与静态确认，未单独在真实模型轮次或桌面壳层复现该窄窗口。

- 0.5.43 的停跟根因与修复在隔离真实宿主中验证：安装版 DSH Web Host 0.3.0-rc.4 + 完整前端（Edge 159.0.4402.72 headless/CDP，标准工作明细模式）由仅回环的脚本模型按 Anthropic Messages SSE 流式输出，不调用外部模型、不读取或复制用户凭据。六轮历史后的目标轮次依次产生运行中 Think、成功 `pwsh`、运行中 Think、参数校验失败的 `pwsh` Error，再继续最后一段长回答。开启自动展开的未修复 0.5.42 两次、0.5.41 一次均复现：插件自动折叠刚结束的 Think 行后，下一运行工具行到来时立即展开，宿主随即移除 `data-chat-following-tail`；0.5.42 两次的 `scrollTop` 停在 1713，内容底部最高到 1843，脱离底部约 3.55–3.96 秒，之后因后续折叠/滚动才恢复。修复候选连续三次运行全程保持贴底（目标轮次底部 1713 → 2418，最终 `gap=0`、`tail=true`），关闭开关的同样轮次也无停跟。新增单测在旧 0.5.42 上先红后绿。真实复现使用脚本模型和 headless Edge，不是对真实模型或 Electron 原生窗口的逐帧人工验收；用户报告的实际桌面窗口经重载到 0.5.42 并点击“回到底部”后恢复了后续新行跟随。

变更历史见 [CHANGELOG.md](CHANGELOG.md)（自 0.3.4 起记录）。
