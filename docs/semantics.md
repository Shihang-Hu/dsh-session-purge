# 删除与脱敏语义（详细）

本文件是 README 的详细版，承载删除/脱敏管线、接口与目录结构的完整说明；README 只保留摘要。两处若有出入，以本文件与代码为准。

## 删除语义

```
ctx.get('sessionQuery').listSessions()           → 会话/驻留/子代理图的统一 live-preferred 枚举（无该服务时回退公开 store + persistence）
ctx.get('sessionProjectionCache')                → 按 header 取校验过的投影行（标题优先来源；无 header 的残留行回退原始域记录）
ctx.get('sessions')                              → 活会话：flush（驻留对象在无代理持有时再驱逐）
ctx.get('sessionPersistence').list()/stat()      → 面板尺寸（快照 sizeBytes）与日志位置交叉校验
ctx.get('storageDomain') → 'session_projcache'   → 投影缓存行（域 + 文件双层）
ctx.get('storageDomain') → 'workspace'           → 工作区记账 + 归档/置顶集合（域 + 文件双层）
$DSH_HOME/sessions/<projectKey>/<id>/            → 磁盘日志目录
%TEMP%/dsh-{subprocess,spill,acl-skill,...}-*    → 内容提及该会话 id 的工具输出目录（归因清扫）
header.parentSession === id                      → 子代理级联
ctx.emit('api-session/removed')                  → 通知全部客户端刷新
```

- 顺序：先删日志并验证删净，再清记账（半删会话不会掉出分组）；清理后逐层事后验证，未净显式报错，可直接重试；
- 工作区记录另走 harness 的 `workspaceRegistry.delete()`（pendingMutation 协议，进程在删除过程中退出也能在下次启动收尾）；无该服务时降级路径写同样的标记，记录删除失败会回滚 order；
- 护栏：会话 id 须匹配 `session-<uuid>`、裸 uuid 或桥接 id（不区分大小写：路由把输入归一为小写，`idVariants` 以小写生成查找变体并保留原始拼写供磁盘目录索引，tombstone 写入小写）；**运行中拒绝（409）**：级联删除与工作区删除在删第一个文件前预检将被删除的整棵级联（深度截断的尾部本就不删；工作区为全部成员的子代理森林），不会先删掉空闲子代再拒绝；级联深度上限 `MAX_CASCADE_DEPTH = 8`，超出以 `cascadeTruncated: true` 显式报告；仅驻留不拒绝（先 `flush` 再清盘）；路径必须落在预期根内；**符号链接一律拒删**；全走 Node `fs`，不经 shell；
- 布局护栏：删除/脱敏前用宿主 `sessionPersistence.stat().location` 交叉核对日志位置；位置落在 `$DSH_HOME/sessions/` 之外、或不在待删目录内时以 **503 拒绝**（fail-closed，避免"清掉账目/改写旧文件但真实日志还在"）；无该 API 的老宿主跳过这项检查；
- 目标不存在时仍幂等：session 返回 `ok` 并在报告里带 `existed: false`（客户端提示"原本已不存在"）；workspace 的 `workspaceRecordDeleted` 为 `false`，不会谎称删掉了记录；
- 纯磁盘残留：目录存在但 header 与投影行都缺失的会话也会出现在列表（`headered: false`，客户端标记「仅磁盘日志」），可单独删除；其子代理归属无法判断；
- **延迟残留自动收尾**：每次成功删除（含级联/工作区成员）会把 id 记入 `$DSH_HOME/state/dsh-session-purge/tombstones.json`。0.5.29 及更早把同一文件放在 `$DSH_HOME/storages/dsh-session-purge/`；0.5.30 首次读取会自动迁移（复制到新位置后删除旧文件）。下次插件实例的第一次 `/list` 会先对这些 id 重跑删除管线——正是宿主在退出时补写投影缓存行之后。用 `deletedAt < 本实例启动时间` 做进程栅栏：本次进程里刚删除的 id 不会被自己回收，避免与随后 shutdown 的补写竞争。全部收尾后自动移除 tombstone 文件（同进程新删除的记录会保留到下次启动）。文件损坏/不可读时**保留原文件不覆盖**，以 `tombstoneError` 上报；工作区删除的已删成员同样在 `finally` 中记录（部分失败/记录删除失败也不丢）。**0.5.23 之前成功删除的历史残留没有 tombstone，升级后仍需手动清一次**；
- `live[]` 每项为 `{ sessionId, flushed, evicted, existed }`：`flushed: true && evicted: false` 表示宿主仍驻留该会话，客户端会提示彻底消失需重启；
- TEMP 清扫按**内容归因**（目录内容提及会话 id 才删），受文件数/字节预算约束（超限报 `budgetHit`；预算中断时去重汇总 `tempSweepTotal` 也带 `budgetHit: true`，即使中断前已删过目录，客户端仍会提示可能还有残留）；整棵级联只扫一次，各会话 `tempSweep[].dirs` 之和可能大于实际删除数（客户端摘要用去重合计 `tempSweepTotal`）。重复删除（尤其批量）在同一插件实例内复用短 TTL 的文件内容缓存（32MB 上限），避免每次重读整棵临时树；2 秒内写过的文件不进缓存，保证刚写的内容按最新内容判定。临时目录被占用/权限不足而删不掉时不再让已完成的删除报错：计入 `tempSweepErrors`，客户端摘要提示「N 个临时输出目录未能删除（可能被占用，可稍后手动清理）」；
- 「删除全部已归档」不新增路由：客户端对每个已归档 id 依次调用 `POST /api/session-purge/delete`，tombstone、级联、临时清扫与驻留处理与单会话删除完全一致；按条独立执行，不是事务；
- 面板尺寸来源：宿主 `sessionPersistence.list()` 能给出会话的存储快照时，行大小取快照 `sizeBytes`（不递归遍历目录）；仅缓存记账行与纯磁盘残留行才现场遍历目录。删除报告里的 `freedBytes` 仍是删除前目录的实际字节数。

## 脱敏语义

实现为**有界、异步的两遍逐帧处理**。上限：单日志磁盘原字节与改写后落盘字节均 ≤64 MiB（先 `stat` 预检，超限不读入；读后复核原 buffer），全帧累计原始解压字节与脱敏文本字节各 ≤256 MiB，单帧原始解压/脱敏文本 ≤32 MiB，帧数 ≤500000，压缩帧按 ≤1 MiB 聚合追加暂存。超限是该文件的失败（`PurgeError` status 413、中英 `message/messageEn`），`redactSession` 在报告条目写 `error/errorEn`，原文件字节不动、备份/暂存清理，其它文件继续。第一遍逐帧异步解压，不保留全日志 `segments`：按本帧 UTF-8 文本单遍替换并计数（完整值优先于同位置前缀、长值优先，后续规则不扫描已插入掩码，相同掩码命中数累加），同时用 `StringDecoder`/行统计流式得到全局换行数与 JSON.parse 失败行数（只保留一条尚未换行的行缓冲，跨帧的行以整个输出上限为界），用仅保留最长 secret−1 字符尾部的 watcher 检查跨帧敏感值，并为每帧脱敏字节记录一枚 SHA-256；无任何替换则原样返回，不写备份/暂存。第二遍重新异步解压、复算替换、核对摘要一致后逐帧异步重压，按 ≤1 MiB 聚合块 `wx` 首写、后续 `a` 追加到原权限暂存；不再构造整份 `redactedSegments`/`after`/`written`。回读校验（暂存一次、原子重命名后的日志一次）重新逐帧异步解压，核对帧数、总文本字节、每帧 SHA-256，并流式检查敏感值绝迹；先报文本不一致再报敏感值残留。帧数与行结构不变，备份、暂存校验后原子替换、失败清理、rename 后失败回滚、成功删备份、`backupResidual/backupError` 与报告字段语义保持；规则未变。CPU 成本因多遍异步校验高于旧同步版。具体逐帧处理同时见 [README.md](../README.md) 的脱敏摘要。

- **并发互斥与陈旧锁回收**：同一会话同一时刻只允许一个脱敏请求——进程内活跃集合 + `$DSH_HOME/state/dsh-session-purge/redact-locks/<小写 sessionId>.lock` 独占创建；第二个请求返回 409（中文 `reason` + 英文 `reasonEn`）。胜利者在成功或失败后由 `finally` 释放，释放仍校验自己的 `token`，不删新主人。锁文件含 `pid`/`acquiredAt`/`token`。陈旧判定只按 PID：有效 PID 存活则永不因年龄被抢；有效 PID 不存在则立即陈旧；损坏或没有可用 PID 的锁先给 5 秒新鲜写入窗口，过期后才可回收。回收按观察到的陈旧代隔离：有效锁用 `token:<token>`，损坏/无 token 用原文 SHA-256，取摘要为 guard key。guard 目录为 `<lock>.reclaim/`，文件名为确定性的 `<key>.<epoch>.guard`：回收者先把完整 JSON（`pid`、`epoch`、`guardToken`、`observed`）写唯一 temp，再 `link(temp, guardPath)` 原子发布，`EEXIST` 表示别人赢该 epoch。最高 epoch 的 owner PID 仍存活时其他回收者返回可重试 409；死 owner 的崩溃 guard 允许创建更高 epoch 接管；损坏/无法读取的 guard 返回带路径的 503。只有最高 epoch 且自己仍为最高者的回收者进入临界区，进入后重新读锁，仅当 identity 仍等于最初观察的陈旧代才 `rm`，随后以 `wx` 建自己的新锁；若普通请求抢先建了新锁，则不删对方、重读后按 409 结束。成功后清理该 key 的 guard 并尝试移除空目录；旧 token/损坏原文的 guard 不阻塞任何新代。兼容边界：guard 的原子发布依赖支持硬链接的文件系统（不支持时双语 500，不能自动回收）；死 PID 被无关活进程复用会保守返回 409 直至手动清理；损坏 guard 需手动清理；极端情况下持锁者写锁被暂停超过 5 秒的新鲜窗口仍属启发式边界。
- **资源上限与错误隔离**：默认 `REDACT_MAX_LOG_BYTES=64 MiB`、`REDACT_MAX_OUTPUT_BYTES=256 MiB`、`REDACT_MAX_FRAME_BYTES=32 MiB`、`REDACT_MAX_FRAMES=500000`、`REDACT_WRITE_CHUNK_BYTES=1 MiB`，均作为常量测试可见。超限在读取前（磁盘）或逐帧解压/替换边界（输出、帧数、结果大小）被拒绝：不进入完成态、原日志不变，备份或暂存若已创建则清理；孤立文件失败不抛整次请求错误而是该条报告有双语 error，其它日志继续。巨量输入不再因无上限占用或整文件同步 zstd 阻塞宿主；即使未超限，异步两遍逐帧校验的 CPU 也高于旧同步实现。
- `secrets`：完整值（6–512 字符，至多 64 项）→ 掩码 `[REDACTED:xxxx…lenNN]`（保留前 4 位与总长）；6–8 位短值会泄露大半，建议改用 `prefixes` 或直接轮换；
- `prefixes`：已知前缀（4–32 位 `[A-Za-z0-9_-]`，至多 64 项），保留前缀、清除其后连续的字母/数字/`_`/`-`；
- 仅"运行中"拒绝（409）；对**当前在界面中打开（驻留）**的会话执行时对话框会给出警告（脱敏只改磁盘日志，界面可能仍显示旧内容），但不阻断——宿主不拦截（界面状态未验证）；
- 依赖 Node ≥ 24.9 的 zstd API（DSH 0.2.2 基线；脱敏不再做运行时降级）。

## 对话显示：自动展开与折叠（客户端）

- **范围**：自动候选只有两类：Think/推理行（`[data-variant="think"][data-state]`，非空 `data-state`，经自身 `DisclosureRow` 控件切换）与 standard/compact「工作明细」模式下非平铺的步骤分组头（`[data-step-process]` 且无 `data-group-expanded-mode`，头部 `button[data-process-activity][aria-expanded]` 内存在 `[data-shimmer]` 即视为运行中）。候选选择器为 `[data-variant="think"][data-state], [data-step-process]`；`AUTO_DISCLOSURE_TOOL_ATTRS`（`data-tool`/`data-sample`/`data-program-call`）与 `autoDisclosureHasToolMarker` 在 `findAutoDisclosureControl`/`readAutoDisclosureRow` 中先于 Think/分组分支拒绝任何带工具标记的节点；`autoDisclosureRowsIn`/`autoDisclosureHasRows`、`queueRows` 与 `onMutations` 的 host 收集也过滤它们，因此即使人造节点同时带 `data-variant="think"`（或 `data-step-process`）与工具标记，也不会入队、点击、追踪或被 `autoDisclosureManualRow` 记为手动接管（控件查找返回 `null`）；读取函数与控件查找对任何非 Think 且非分组的元素同样直接返回 `null`，即使被直接传入也不会点击。工具调用卡片（`[data-tool][data-state]`、bash 样本 `[data-sample][data-state]`、程序调用 `[data-program-call][data-state]`，含 `ToolRow`/`QuestionToolRow`/`SkillRow`/`PresentRow`/`CordisDefineRow`/`CuaActionRow` 等形态）完全排除：不点击、不追踪、不计归属，宿主或读者自己展开/收起不受影响；`cordis_run`/`cordis_stop`/`cordis_undefine` 不可折叠卡片、`schedule_create`、无 DisclosureRow 控件或 `aria-expanded` 形状不符的候选直接跳过，运行期本就没有宿主折叠控件的 `skill`/`present` 同样不参与。`ModelRetry` 重试状态行（`data-retry-row`）、斜杠命令状态行、agent-team 命令行与自管理 `workflow-run` 面板不在范围内。
- **决策**：Think 行 `preparing`/`running` 且折叠→展开；`ok`/`error`/`stopped` 且仍展开、由本插件打开、未被手动接管→折叠；其余一律不点（读取不到控件、状态缺失或 `aria-expanded` 不是精确 `'true'`/`'false'` 时跳过）。步骤分组以头部 `[data-shimmer]` 存在映射为进行中、消失映射为已结算，由同一决策函数处理；平铺分组（带 `data-group-expanded-mode`）与历史行/已关闭历史分组不触碰；已由读者或宿主打开、但不是本插件打开的行在结束后保持打开。
- **手动优先**：只有真实激活该 Think 行/分组的 DisclosureRow 控件（点击控件本身或内部会触发切换的子元素、对控件按 Enter/Space）才算接管：点击摘要里的文件链接、`ask_user_question` 面板按钮等会停止传播的子控件、折叠控件之外的元素或已展开正文都不算（正文点击不会触碰折叠控件）。插件自己的合成点击由派发期间的 `autoClicking` 标志排除；带工具标记的节点已被排除在候选之外，对它的点击只属于宿主/读者，不会被记为插件的手动接管。一旦记为手动接管，该元素进入粘性 `readerOwned` WeakSet 并立即从 `tracked` 删除，之后任何自动评估都跳过它。键盘焦点位于已展开内容内部（且不在控件上）时，自动折叠被跳过并删除归属，把该行/分组交还读者，避免卸载或隐藏当前焦点。开关关闭期间被动的 click/keydown/composition 监听仍保留，关闭期间的手动选择与 IME 组合状态在重新开启后继续生效。
- **焦点与输入法**：只有步骤分组头在点击前以 `focus({preventScroll:true})` 预置焦点，因为宿主分组头 handler 的 `onClick` 会同步 `focus()` 再 `toggle()`，预置后该次 focus 不滚动聊天视图；普通 Think 行的 DisclosureRow 控件不预聚焦（宿主本就不会因点击而聚焦它们）。点击后若 `document.activeElement` 改变：点击前没有有效焦点（`null`/`body`/`documentElement`）则 `blur()` 刚获得焦点的元素，否则在有效前驱仍连接时以 `preventScroll` 恢复。插件在 `document` 捕获阶段跟踪 `compositionstart`/`compositionend`（冒泡被停止也漏不掉）：组合期间所有自动点击暂缓、`pending` 保留且不消耗重试额度；`compositionend` 后递增 `compositionGeneration` 使旧补扫失效，若 `pending` 非空则在下一次宏任务复查 generation/enabled/composing 后再调度（让编辑器自身的 `compositionend` 处理器先结束），不轮询。关闭开关会递增 generation 使待执行补扫失效，但保留真实组合状态到 `compositionend`。
- **统一 per-flow settle barrier 与全局串行调度**：运行时按 flow 维护 `barriers`，每个 flow（不在聊天列中的行共享 `null` 桶）任一时刻至多一个屏障；它只由一次性 120 ms timer 与所属 `[data-conversation-scroll]` 的 `scrollend` 监听组成（只认真实 `event.target === scroller`），旧 timer、旧 listener、无关 scrollend 和被替换/已释放的旧回调都因 `barrier.finished` 与 `barriers.get(flow) === barrier` 校验而无效。新挂载的 `[data-chat-flow]`（排除分组体内 `data-step-process-content`）或启动时已存在的列触发挂载屏障，它只阻塞所属 flow 的自动点击；尚未就绪（`readyFlows` 未含）的 flow 下新增候选时也为其挂上同一屏障。冷加载空列若尚无首批候选，首批行到达时允许用同一 flow 的新屏障替换旧的挂载等待、从该提交重新计满 120 ms（正在计时的 click 屏障不在此列：`armBarrier` 仅在已有屏障不是 click 且 `awaitingRows` 时才允许替换）；已有首批行之后仅流式追加与状态变化不再重启或新增挂载屏障。**任何一次插件派发的自动点击（Think 行或分组头，展开或折叠）**立即结束当前评估批，未评估候选退回 `pending`，并给该 flow 启动 `click:true` 的冷却屏障；任何 flow 只要存在 click 屏障，全局 `hasClickBarrier()` 都为真，`schedule/flush/evaluate` 都不再点击，直到所有 flow 的 click 屏障全部释放。之后到达的行、状态变化与异步提交只复用现有屏障，不重置计时；同步提交在 `click()` 返回后即完成归属对账（展开见 `aria-expanded=true` 转 `owned` 并重置额度；折叠若已读到 `false` 则清除归属）；异步 `aria-expanded=false` 若在 click 屏障已释放后才到，由 `noteOwnedCollapse` 从实际提交时刻再起新的 click 冷却。点击后等待避免宿主尚在提交展开/收起与补偿位置时又叠上第二个合成点击；挂载等待避免新视图恢复/夹紧滚动过程中被插件插入点击。步骤分组头展开点击后，组内候选 Think 行（折叠状态下也已挂载，经 `autoDisclosureRowsIn(row, false)` 收集）进入 `pending`，等本次 click 屏障释放后才逐个评估、逐个点击；工具卡片不是候选，不会被加入队列或点击。
- **归属、重试与迟到提交**：每个被跟踪的候选（Think 行或步骤分组）只保留一个显式归属阶段 `opening`（展开点击已派发，尚未见宿主确认打开）/`owned`（已见 `aria-expanded=true`，确认由本插件打开）/`closing`（折叠点击已派发，尚未确认关闭）/空（无归属，条目可只保留重试状态）；`paused` 只标记开关关闭期间保留的条目。纯决策函数接收的 `autoExpanded` 即非空阶段，不再用 `expandedByUs`/`expandRequested` 等并行布尔。`opening` 见 `aria-expanded=true` 转 `owned` 并把 `attempts` 清零；`owned`/`closing` 见 `aria-expanded=false` 时阶段清空。只有成功派发的自动点击才消耗 `attempts` 并更新 `lastAction/lastActionAt`，点击未派发（`disabled`、缺 `click` 或抛错）时回滚阶段与这些字段（此前未跟踪则删除条目）。同一元素同一动作 1 秒内不重试，`attempts` 最多 3 次；确认为已展开后重置额度，使折叠拥有独立的 3 次预算。**迟到收起归属修复（0.5.46）**：已结算候选点击折叠后宿主可能延迟提交 `aria-expanded=false`；若冷却期间行内 `childList`/属性变更把它重新入队，而节流重评返回 `action=null`，旧逻辑在重试额度耗尽后（尤其第 3 次/最后一次折叠点击被忽略时）会删除 `closing` 条目，导致之后到达的提交无法再建立冷却、下一候选可能在宿主提交收起的同一时刻被点击。现在 `evaluate` 在 `action=null` 时的保留条件是 `settled && expanded===true && phase==='closing' && (retryBudgetLeft || finalAttemptCooling)`：`retryBudgetLeft` 为 `attempts < 3`，`finalAttemptCooling` 为 `lastAction === 'collapse' && at - lastActionAt < 1000`（最后一次折叠仍处于 1 秒同动作节流/确认窗）。超过该窗口后的惰性重评，以及已确认关闭、历史、额度耗尽、断开或不可读的条目仍会释放，不会永久留在 `tracked`。`noteOwnedCollapse` 在属性/子节点变更记录命中候选时调用：仅当跟踪条目的阶段仍为 `closing` 且实际读到 `aria-expanded=false` 时，才在所属 flow 上调用 `armBarrier(flow,{click:true})`——已有屏障复用且不重置，已释放则从提交时刻起新冷却。
- **观察、清理与开关生命周期**：`MutationObserver` 只订阅 `data-state`、`data-expanded`、`aria-expanded`、`data-shimmer`、`data-group-expanded-mode` 与 `childList`（`subtree`）。属性记录取 `record.target.closest(候选选择器)`，仅当 `!autoDisclosureHasToolMarker(host)` 时加入 `pending` 并调用 `noteOwnedCollapse`；childList 记录对新增节点：命中外层 `[data-chat-flow]` 则挂载屏障，否则若其所属 flow 未就绪也挂载屏障，并把新增节点子树内/邻近的候选入队（`autoDisclosureRowsIn` 与 `queueRows` 的 `closest` host 收集均过滤带工具标记的节点）；对移除节点（`removedNodes`）由 `forgetRemoved` 立即删除已断连的候选（`tracked`/`pending`），并丢弃 flow 或 scroller 已断连的屏障（timer/listener 一并取消）；记录目标若落在候选上同样先经 `autoDisclosureHasToolMarker` 过滤，再加入 `pending` 并调用 `noteOwnedCollapse`（覆盖移除 `data-shimmer` 等场景）。`autoDisclosureHasRows` 复用过滤后的 `autoDisclosureRowsIn(flow, true)`：列内只有带工具标记的重叠节点时不会被当作已有候选，也不会据此把 flow 标为就绪。记录处理完若 `pending` 非空则 `schedule()`：`disposed`、未启用、已排队、`composing` 或存在 click 屏障时不排微任务；微任务触发后再次检查，若期间进入组合或出现 click 屏障则保留 `pending` 返回；`flush` 遇 `composing` 或 click 屏障直接返回，逐行评估，某行成功点击即把其余仍连接的候选退回 `pending` 并结束本批，随后清理已断连的 `tracked` 条目，若仍有 `pending`、无 click 屏障且存在不处于屏障后的候选（`hasReadyPending`）则再次调度。`tracked` 强引用只为仍在运行或仍需归属/重试记账的候选保留，历史行不建条目；`trackedCount` 只是 `__internals` 测试只读计数。`start` 先装被动监听、创建 observer，对启动时已存在的每个 flow 挂载屏障，把断连条目清掉、其余条目标 `paused`，再把现存候选入队并调度。`stop` 置未启用、递增 composition generation、丢弃全部屏障与 `pending` 并断开 observer，但保留 `tracked`；重开后 `paused` 条目在首次读取时清除 `paused`，若已不在进行中则作为历史直接删除（不折叠），仍在运行/已拥有的继续正常收尾。`dispose` 在 `stop` 之外移除被动监听并清空 `tracked`、`readerOwned`、`readyFlows` 与队列。`localStorage['dsh.session-purge.auto-disclosure']` 只有 `'0'` 关闭，默认开启；`ctx.effect` 缺失时不启动观察器，无 DOM 时跳过，不监听 `storage` 事件同步其它标签页。
## 目录结构与接口

```
dsh-session-purge/
├── package.json          # 包清单：dsh.bundle.patch + dsh.client 声明
├── cordis.patch.yml      # bundle 层：向 profile 插入插件行
├── lib/index.js          # 宿主半：删除/脱敏管线 + 四个认证 Fetch 路由
├── lib/client.js         # 客户端半：设置面板 / 脱敏对话框
├── locale/{en,zh}.json   # 插件管理器的标题/描述元数据
├── icon.svg              # 插件管理器图标
├── docs/semantics*.md    # 本文件的两种语言版本
├── test/purge.test.mjs   # 宿主半单元测试（假 ctx + 临时 DSH home）
└── test/client.test.mjs  # 客户端半 headless 测试（bundle 契约 + 纯函数 + 最小假 DOM，无渲染器/真实浏览器）
```

四个路由注册在 `ctx.connection.fetch`，由 DSH 统一执行 Host/Origin 校验、浏览器/API Peer 认证，并且只允许 owner Peer 调用；插件不再维护自己的 loopback/Origin 判断。

```
GET  /api/session-purge/list             → { ok, sessions: [...], housekeeping }（行含 workspaceId / workspace / headered；housekeeping 报告本次自动收尾的 checked / cleaned / removed / remaining / problems / retry，removed 是实际清掉残留的条数，retry 表示下次 /list 会再试）
POST /api/session-purge/delete           → { sessionId } → { ok, sessionId, deleted[], freedBytes, projRows, wsRefs, tempSweep[], tempSweepTotal, tempSweepErrors, live[], descendants[], cascadeTruncated, existed }；延迟收尾记录写入失败时另带 tombstoneError
POST /api/session-purge/delete-workspace → { workspaceId } → { ok, sessionId (=workspaceId), workspaceId, workspaceTitle, deleted[], failures[], freedBytes, projRows, wsRefs, tempSweep[], tempSweepTotal, tempSweepErrors, live[], workspaceRecordDeleted, cascadeTruncated }；部分失败时不删工作区记录，延迟收尾记录失败时另带 tombstoneError
POST /api/session-purge/redact           → { sessionId, secrets?, prefixes? } → { ok, sessionId, files[], changedFiles, totalReplacements, backupsResidual, failures }
```

错误响应（列表/删除/工作区/脱敏）为 `{ ok: false, reason, reasonEn }`：`reason` 为中文，`reasonEn` 为插件显式错误的英文版本（含记账/工作区问题明细）；非插件预期异常透传底层错误文本。脱敏报告的 `files[]` 条目失败时带 `errorEn`，未检测到帧时带 `noteEn`。锁文件位于 `$DSH_HOME/state/dsh-session-purge/redact-locks/`（每条会话一个 `.lock`），不属于会话语料。
