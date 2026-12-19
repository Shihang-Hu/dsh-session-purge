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

- **范围**：仅运行中的 Think 行（`[data-variant="think"][data-state]`）、可折叠工具调用卡片（`[data-tool][data-state]`、bash 样本 `[data-sample][data-state]`、程序调用 `[data-program-call][data-state]`）与 standard/compact 下活跃的步骤分组头（`[data-step-process]` 且无 `data-group-expanded-mode`，头部 `button[data-process-activity][aria-expanded]` 内有 `[data-shimmer]` 表示运行中）。`cordis_run`/`cordis_stop`/`cordis_undefine`、`schedule_create` 与无 DisclosureRow 控件的行不会触发任何点击；`skill`/`present` 运行期没有宿主折叠控件，只有结算后才有，因此不参与自动展开。重试状态行、命令状态行、agent-team 命令与自管理 `workflow-run` 面板不在范围内。
- **决策**：状态为 `preparing`/`running` 且折叠→展开；状态为 `ok`/`error`/`stopped`（分组为 `data-shimmer` 消失）且当前展开、由本插件展开、未被手动接管→折叠；其余一律不点。历史行/历史分组不触碰；已打开但非本插件展开的行在结束后保持打开。
- **手动优先**：只有真实激活该行/分组的 DisclosureRow 控件（点击控件本身或内部触发切换的元素、对控件按 Enter/Space）才记为接管；摘要中的文件链接、问答面板按钮等停止传播或位于控件外的子元素不记；已展开内容内的键盘焦点也会阻止自动折叠并视为接管。开关关闭时仍保留被动的 click/keydown/composition 监听，手动选择在重新开启后继续有效。
- **焦点与输入法**：普通 DisclosureRow 控件不预聚焦（宿主不会因点击而聚焦它们）；只有步骤分组头在点击前 `focus({preventScroll:true})`，使宿主 handler 的同步 `focus()` 不滚动，点击后若焦点被移走则用 `preventScroll` 恢复（无有效前驱则 `blur()`）。`document` 捕获阶段跟踪 `compositionstart`/`compositionend`：组合期间所有自动点击暂缓且不计重试；`compositionend` 后下一个宏任务再补扫（先让编辑器的 compositionend 处理器完成）。关闭开关取消待执行的补扫，但保留真实组合状态到 `compositionend`。
- **统一 per-flow settle barrier 与全局串行调度**：运行时按 flow 维护 `barriers`，每个 flow（不在聊天列中的行共享 `null` 桶）任一时刻至多一个屏障；它是纯 120 ms 一次性计时 + 所属 `[data-conversation-scroll]` 的 `scrollend` 监听（只认真实 `event.target === scroller`），旧 timer、旧 listener、无关 scrollend 和被替换/已释放的旧回调都因 `barrier.finished` 与 `barriers.get(flow) === barrier` 校验而无效。新挂载 `[data-chat-flow]`（排除分组体内 `data-step-process-content`）或启动时已存在的列触发挂载屏障，它只阻塞所属 flow 的自动点击。冷加载空列若尚无首批可评估行，首批行到达时允许用同一 flow 的新屏障替换旧等待、从提交重新计满 120 ms；已有首批行之后仅流式追加与状态变化不再重启或新增挂载屏障。**任何一次插件派发的自动点击（行或分组，展开或折叠）**立即结束当前评估批，未评估候选退回 `pending`，并给该 flow 启动 `click:true` 的冷却屏障；任何 flow 只要存在 click 屏障，全局 `hasClickBarrier()` 都为真，`schedule/flush/evaluate` 都不再点击，直到所有 flow 的 click 屏障全部释放。后到行、状态变化和一次点击后的异步提交只复用现有屏障，不重置计时；同步提交在 `click()` 返回后即完成归属收尾，异步 `aria-expanded=false` 若在 click barrier 已释放后才到，则由 `noteOwnedCollapse` 从实际提交时刻再起新的 click 冷却。点击后等待避免宿主尚在提交展开/收起与补偿位置时又叠上第二个合成点击；挂载等待避免新视图恢复/夹紧滚动过程中被插件插入点击。
- **行归属与手动优先**：每行只保留一个显式归属阶段 `opening`（已派发展开，尚未见宿主确认打开）/`owned`（宿主确认由本插件打开）/`closing`（已派发收起，尚未确认关闭），另以 `paused` 表示开关关闭期间保留的归属；非空阶段即传给纯决策函数的 `autoExpanded`，不再用 `expandedByUs`/`expandRequested` 等并行布尔。`aria-expanded=true` 把 `opening` 确认为 `owned` 并重置折叠预算；`aria-expanded=false` 或稳定后无需动作会清除/释放归属。真实用户点击/键盘激活该行或分组的 DisclosureRow 控件立即加入粘性 `readerOwned` WeakSet、丢弃 tracked，以后任何自动评估都跳过它；关闭开关期间的手动操作和 IME 组合状态也保留。摘要文件链接、问答面板按钮或根之外控件不记手动；非真实合成的点击由 `autoClicking` 在派发期间区分。键盘焦点位于展开内容时跳过自动折叠并释放归属，交由读者。只有实际成功派发的自动点击才消耗 attempts 并更新 `lastAction/lastActionAt`；点击未派发（disabled/缺 click/抛错）回滚这些字段。同一元素同一动作 1 秒内不重试，最多 3 次；展开确认成功后重置 attempts，使折叠有独立的 3 次额度。
- **观察、清理与开关生命周期**：`MutationObserver` 只订阅 `data-state`、`data-expanded`、`aria-expanded`、`data-shimmer`、`data-group-expanded-mode` 与 `childList`（`subtree`），按记录增量入队（属性记录取 `closest` 行、childList 取新增节点子树/flow/父候选），微任务合并；只在启动或重新开启做一次根扫描。`composing` 为真或存在 click 屏障时 `schedule` 不排微任务，`pending` 保留，`compositionend` 后由 generation 守卫的宏任务补扫。`removedNodes` 中已断连的整棵子树立即从 `tracked`/`pending` 释放，flow 或 scroller 被移除会 drop 它的屏障。`tracked` 强引用只为正在运行或仍需归属记账的行/分组保留，历史行不建条目；`trackedCount` 是测试只读计数。`stop` 断开 observer、取消所有 barrier 的 timer/listener、清空 `pending` 并累加 composition generation，但保留 tracked 供下次 `start` 标 `paused`；`start` 清断连条目、暂停其余归属、扫描现存行和 flow。重开后已结束的旧行保持现状（历史不折叠），仍在运行的已拥有行继续正常收尾。`dispose` 更清空 tracked/WeakSet/队列并移除被动监听。`localStorage['dsh.session-purge.auto-disclosure']` 只有 `'0'` 关闭，默认开启；`ctx.effect` 缺失时不启动观察器，无 DOM 时跳过，多浏览器标签不监听 storage。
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
