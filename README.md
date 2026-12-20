# dsh-session-purge

[![self-check](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml/badge.svg?branch=main)](https://github.com/Shihang-Hu/dsh-session-purge/actions/workflows/self-check.yml)

[English](README.en.md) | 简体中文

> [!IMPORTANT]
> 社区第三方插件，与 DeepSeek 官方无隶属关系。所有接入点都是 DSH 的内部实现面（未文档化 API）。
> 当前兼容基线为 Windows x64 的 `@deepseek-ai/dsh-desktop` **0.3.0-rc.4**、Node **≥24.9**。升级 DSH nightly/alpha 可能静默破坏兼容；升级后应在真实页面复核自动展开，并运行 `npm run verify`（应为 **157/157**）。详见[已知限制](#已知限制如实)。

> [!WARNING]
> **删除即永久，无回收站**：磁盘日志、投影缓存、工作区记账与工具输出临时文件都会清除。脱敏只改写本地日志，**不能替代密钥轮换**。

管理 DeepSeek Harness 会话数据：

- **永久删除**：单会话、整个工作区或面板内全部已归档会话，级联清理子代理及托管残留。
- **原地脱敏**：把完整敏感值或前缀匹配值掩码写入会话 zstd 日志，保留对话与帧结构；写回前后校验，失败回滚或保持原文件。
- **对话显示**：可在运行中自动展开思考/推理行与活跃步骤分组头，整轮结束后按原生设置收起插件自己展开的项。

## 入口

| 位置 | 功能 |
|---|---|
| 设置 → **会话清理** | 按工作区分组的会话列表（默认收起，搜索时展开）、刷新与搜索、「仅缓存记账」筛选、单会话脱敏/复制 ID/两击删除、工作区两击删除、列表上方「删除全部已归档」操作条。 |
| 面板底部「对话显示」 | 开关 **「运行中自动展开思考与步骤分组」**（默认开启）。只作用于 Think/推理行和活跃步骤分组头，工具调用卡不参与。 |
| 面板底部「重置页面 UI 布局」 | 提供只清布局白名单的控制台指令，详见[页面布局重置](#页面布局重置)。 |

单会话、工作区与批量删除都需同一位置两次点击；`Esc`、10 秒或点击别处撤防。行删除与工作区删除的运行态检查覆盖当前视图隐藏的会话/后代；工作区部分失败时保留工作区记录并逐条报告；已归档批量删除按条调用单会话删除路由，不是事务，运行中的跳过、驻留的照删、可在当前请求完成后停止。删除结果在底部固定通知中汇总（不推动列表滚动，×/`Esc`/15 秒关闭）。

面板、通知和脱敏对话框跟随 DSH 客户端 `locale` 服务当前语言（中/英），宿主错误同时返回 `reason` 与 `reasonEn`；脱敏单文件细节带 `errorEn`/`noteEn`，旧宿主缺字段时回退中文。

## 对话显示：自动展开与折叠

**范围**：仅两类候选，且在收集与判定前先排除任何带工具标记的节点。

- Think/推理行：`[data-variant="think"][data-state]`，通过其自己的 disclosure 控件操作；`preparing`/`running` 为活跃，`ok`/`error`/`stopped` 为已结算。
- 步骤分组头：非平铺的 `[data-step-process]`（无 `data-group-expanded-mode`）内 `button[data-process-activity][aria-expanded]`；头部含活跃 `[data-shimmer]` 时为运行中，失去后为已结算。
- 工具卡（`data-tool`、`data-sample`、`data-program-call`）、历史行、不可折叠卡片和其它行不点击、不追踪、不计归属。

**动作**：

- 活跃且折叠 → 自动展开；活跃且已展开不动作。
- 已结算且展开 → 仅当本插件已确认展开它、读者未接管、原生设置允许且整轮运行已结束时自动收起。
- 整轮运行标记 `[data-chat-running="true"]` 存在时（含结算时短暂 `data-holding` 占位）只展开、不折叠，避免原生 `keepAboveClosing` 在底部预留大段折叠留白；标记从有到无时才重排跟踪项。旧宿主没有该标记时沿用“结算后折叠”的行为。
- **原生设置只读约束**：经可选 `ctx.get('configForms')` 读取并订阅 `ui-chat` 的已接受快照，不写回、不复制原生控件、不加入硬依赖 `inject`。仅当「工作步骤展示」不是 `verbose`（完全展开）且「收起时机」为 `completion`（回答结束后）时允许自动折叠；`next-input` 或 `verbose` 下只展开并保留归属，宿主自行重置或后续切回允许时再处理。`loading`、畸形/空/未知快照、抛错的服务/getter 全部保守禁止折叠；`unavailable` 保留最后已接受值，缺失旧表单时回退旧行为。原生设置先乐观更新界面、Host 接受后共享表单才变更，因此回包前短窗口仍可能按旧值执行。多个监听者共享一份原生订阅，仅在有效权限变化时收到通知。
- **不需要滚动或轮询调度**：DOM 变更合并到一个微任务评估，原生策略变为允许时由 `refresh()` 重排跟踪项；不写 `scrollTop`，不等待 `scrollend`，没有冷却/轮询计时器、布局屏障或全局串行门禁，同批的活跃组头与组内 Think 行可一并展开。唯一的计时任务是输入法结束后的单次宏任务。

**手动、焦点与输入法优先**：

- 只有点击/键盘激活候选自己的折叠控件才算接管，并立即释放归属、终生优先；点击正文、链接、辅助按钮不算。键盘焦点位于展开正文内时不会自动收起，并释放归属。宿主自行重置（`aria-expanded=false`）或节点移除也会释放。
- 仅步骤组头点击前以 `focus({preventScroll:true})` 预聚焦，抵消宿主组头 `onClick` 无条件 `focus()` 造成的滚动，再恢复原阅读焦点；普通 Think 控件不预聚焦。宿主点击处理抛错时仍在 `finally` 恢复焦点。
- 输入法组合期间（`compositionstart` 至 `compositionend`）暂缓自动点击与焦点移动；结束后保持阻塞，用一次性宏任务补扫，确保宿主/编辑器自己的 `compositionend` 处理先完成（浏览器可能在监听器之间执行微任务检查点）。新组合开始、关闭或销毁会使旧任务失效。自动操作只按 1 秒同动作间隔、最多 3 次派发，确认展开后重置折叠预算；第三次仍未确认即进入弱引用终止态，后续 DOM 变更不重开周期，已移除节点不强留。
- 开关存于 `localStorage['dsh.session-purge.auto-disclosure']`（`'1'`/`'0'`，缺失或非法视为开启），默认开启。关闭方式：取消勾选，或执行 `localStorage.setItem('dsh.session-purge.auto-disclosure','0')` 后重载；删除该键恢复默认。**关闭会立即释放当前归属并清空待处理工作**；被动监听仍记住关闭期间的手动/输入法状态，重新开启只扫描当时挂载的活跃/折叠候选，不再自动折叠关闭前已展开的项。插件销毁时解除监听和观察器；同一浏览器其它标签页不会即时接收开关变化（桌面单窗口不受影响）。
- 自动点击依赖宿主内部聊天 DOM 与 `configForms` 结构；宿主改版可能让它静默跳过，不会影响删除/脱敏面板或其它界面。

更细的字段与边界见[语义文档](docs/semantics.md)。

## 页面布局重置

客户端无内置面板；在「会话清理」底部复制指令，F12 → Console 粘贴执行（重载后仍空白则手动重启客户端）：

```js
['dsh.sidebar-right.v1','dsh.sidebar-browser.v1','dsh.workspace.view.v5','dsh.conversation.contentWidth','dsh.trajectory'].forEach(p=>Object.keys(localStorage).filter(k=>k.startsWith(p)).forEach(k=>localStorage.removeItem(k)));
location.reload();
```

只清布局白名单前缀（含按会话键），不动快捷键、草稿、终端与计划任务。

## 删除语义

- 接口位于 `ctx.connection.fetch` 的四个路由（`GET /api/session-purge/list`、`POST .../delete`、`.../delete-workspace`、`.../redact`），由 DSH 统一认证和 Host/Origin 校验，只允许 owner Peer。
- 枚举优先 `sessionQuery.listSessions()`；标题优先取投影缓存校验行；大小优先取持久化快照；无 header 的纯磁盘目录、父会话已不存在的孤儿子代理也会列出并可单独删。旧宿主回退公开 store/persistence。
- 先删日志并验证删净，再清投影缓存/工作区记账并复核；带路径根目录与符号链接守卫，删除/脱敏前用 `sessionPersistence.stat().location` 交叉校验，不符以 503 拒绝。运行中（含级联后代或工作区成员的子代理森林）在删任何节点前整体 409；驻留会话先 flush 再清，代理仍占有或宿主无法释放时报告。级联深度上限 8，截断以 `cascadeTruncated` 报告。
- 工作区优先走 `workspaceRegistry.delete()`（可跨重启收尾），无该服务才用带版本头守卫与失败回滚的文件降级路径；成员部分失败不删工作区记录。
- 成功删除的 id 写入 `$DSH_HOME/state/dsh-session-purge/tombstones.json`（旧 `storages/` 文件首次读取自动迁移）。下一次插件实例首次 `/list` 重跑这些 id，清掉宿主退出时可能回填的缓存行；`deletedAt < 实例启动时间` 隔离本进程新删项。损坏 tombstone 保留并报告 `tombstoneError`。
- TEMP 清扫按内容归因，仅删名称匹配 `dsh-{subprocess,spill,acl-skill,shell,workspace-changes}-*` 且内容提及 id 的目录；整棵树只扫一次，受 4000 文件/512 MiB 扫描预算、单文件 32 MiB 跳过和短 TTL 文本缓存约束；无法删除的目录计入 `tempSweepErrors` 不报整次失败，命中预算则报告可能仍有残留。完整顺序、字段与护栏见[语义文档](docs/semantics.md)。

## 脱敏语义

- 只拒绝运行中会话；界面中驻留打开的会话会警告（界面可能仍显示旧内容），但不阻断。完整值（6–512 字符，保留前 4 位与长度的掩码）与前缀（4–32 位，保留前缀并清除后续连续字母数字/`_`/`-`）合并为一次长值优先匹配，不二次改写已插入掩码。
- 同会话互斥：进程内集合 + `$DSH_HOME/state/dsh-session-purge/redact-locks/<小写 id>.lock`。活 PID 的锁永不因年龄被抢；死 PID 锁立即、损坏/无 PID 锁超过 5 秒新鲜窗后，经按陈旧代隔离的原子 guard（依赖硬链接）只允许一个回收者，迟到者不会删新锁；失败/成功都在 `finally` 校验 token 后释放。
- zstd 逐帧解压/重压，先写同目录临时文件并校验，再原子替换并回读；失败保持/恢复原文件并清暂存。备份清理失败不回滚已脱敏文件，以 `backupResidual/backupError` 报告。替换前后行统计与敏感值 watcher 必须通过；仅跨帧存在的敏感值也会在全局检查中被拒绝而不是误报“无匹配”。真正非法 UTF-8 字节按原字节保留，合法游程仍替换。
- 上限：单日志磁盘/结果 **64 MiB**、累计解压与脱敏文本各 **256 MiB**、单帧 **32 MiB**、单行 UTF-8 **8 MiB**（原文与脱敏后分别计，跨帧拼装后在解析前拒绝）、最多 **500000 帧**、暂存单次 `writeFile` 严格 **≤1 MiB**。超限按文件返回双语 413 或写回校验错误，原文件不动、其它文件继续。完整实现边界与已知内存/CPU 取舍见[语义文档](docs/semantics.md)。

## 目录与安装

```
lib/index.js        宿主半：删除/脱敏管线、锁与认证 Fetch 路由
lib/client.js       客户端半：设置面板、脱敏对话框、自动展开运行时
docs/semantics*.md  删除/脱敏/对话显示的详细契约（中英）
locale/ icon.svg    插件管理器元数据与图标
test/               Node 单测（宿主 + 客户端最小假 DOM）
scripts/self-check.mjs  包表面、元数据、文档计数一致性
```

无 npm 依赖，要求 Node ≥24.9。把仓库放入 DSH profile 的 `node_modules/dsh-session-purge` 并在 profile 配置中加载，或按宿主插件管理器要求安装（会修改 profile）。纯客户端改动重载页面即可；含宿主半改动需重启客户端一次。

## 测试

```bash
npm run verify   # 语法 + self-check + 全部测试
```

当前 **157/157**（宿主 105、客户端 52）。GitHub Actions 在 push/PR 的 Ubuntu 与 Windows × Node 24 运行；无 zstd 的运行时按原逻辑跳过脱敏用例。版本与文档计数由 self-check 校验。

0.6.0 的验证范围：`npm run verify`、独立只读审计与最终复核、`npm pack --dry-run`、安装副本同步核对。0.5.49 的隔离真实 DSH Web Host 0.3.0-rc.4 + Edge 159 headless/CDP + 回环脚本模型曾对旧实现记录 390 个采样全程 `followingTail=true`、最大 gap 0、底部留白 0、0 次中途折叠；该记录不等于 0.6.0 的真实页面端到端验收。本轮未调用外部真实模型，也未在原生 Electron 桌面人工点击验收。

## 已知限制（如实）

- **删除不可恢复**，不回收 `attachments` 引用计数；已归档批量删除不保证回滚或全有或全无。TEMP 是内容归因：从未提及 id 的输出会留下，其它会话中提及该 id 的目录会被整目录删除（包括正在运行的目录）；单文件 >32 MiB 被扫描跳过且不提示，预算中断可能仍有残留。级联预检与逐节点删除之间仍有极小竞态，可能中途 409 后重试清理。
- **非规范小写磁盘目录**在大小写敏感文件系统上可能定位不到；规范布局不受影响。驻留会话若仍被宿主 agent 占用会保守跳过并提示重启后清；已删历史残留无 tombstone 时仍需手动清一次；Electron 渲染缓存可能短期显示旧内容（推断）。
- **脱敏按原文匹配**：日志是 JSONL，敏感值中的引号/反斜杠/换行会转义，这类值用原文匹配不到，建议改用前缀或轮换。单行 >8 MiB 的日志会被 413 拒绝（不是删除），需先外部拆行/轮换；CPU 与耗时因多遍异步校验高于旧同步版。强杀写回过程可能留下含明文备份 `*.dsh-session-purge.bak` / 暂存 `*.dsh-session-purge.tmp`，插件重启不会自动清理，请手动删除。畸形字节保留但行计数/watcher 按 U+FFFD 视图，大量非法字节可能提前触发行上限；死 PID 被活进程复用时保守拒锁；guard 原子发布需硬链接支持，损坏 guard 需人工处理。
- **自动展开**依赖未文档化 DOM 与可选 `configForms`：宿主改版、字段改名、多聊天视图并存或服务晚于插件注册可能让它静默失效/全局运行标记阻塞其它视图；`unavailable` 且从未接受值、缺失旧表单时使用兼容回退而非严格拒绝。自动展示不改原生整轮折叠实现。关闭开关会释放当前归属；关闭期间的自动展开不存在，重新开启只处理当前活跃候选。
- 仅提供界面中英双语；其它界面语言回退英文/静态中文词典。设置页的脱敏对话框等待可取消，但取消只放弃客户端等待，宿主操作可能仍在后台继续。
