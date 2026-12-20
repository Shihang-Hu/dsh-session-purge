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

实现为**有界、异步的两遍逐帧处理**。上限：单日志磁盘原字节与改写后落盘字节均 ≤64 MiB（先 `stat` 预检，超限不读入；读后复核原 buffer），全帧累计原始解压字节与脱敏文本字节各 ≤256 MiB，单帧原始解压/脱敏文本 ≤32 MiB，单行 UTF-8 字节 ≤8 MiB（`REDACT_MAX_LINE_BYTES`；脱敏前原文按 `line`、脱敏后文本按 `redacted-line` 分别计，跨帧拼装后的同一逻辑行整体计入，在 join 或 `JSON.parse` 前拒绝），帧数 ≤500000，暂存按 ≤1 MiB 合并且每次 `writeFile` 严格 ≤1 MiB（单个更大压缩帧按 `Buffer.subarray` 切片追加）。超限是该文件的失败（`PurgeError` status 413、中英 `message/messageEn`），`redactSession` 在报告条目写 `error/errorEn`，原文件字节不动、备份/暂存清理，其它文件继续。第一遍逐帧异步解压，不保留全日志 `segments`：按本帧字节的无损规则单遍替换并计数（完整值优先于同位置前缀、长值优先，后续规则不扫描已插入掩码，相同掩码命中数累加）；合法 UTF-8 帧直接经 `isUtf8` 快路径解码、替换（无替换复用原 segment）；帧边界切进多字节码点等非法 UTF-8 帧以严格 RFC 3629 的 `utf8SequenceLength` 拆成最大合法 UTF-8 游程与原始非法字节段，只对合法游程解码/替换/重编码，原始非法字节与边界片段原样复制（Pass 1/Pass 2 共用 `redactFrame`），不注入 U+FFFD。同时用 `StringDecoder`/行统计流式得到全局换行数与 JSON.parse 失败行数（每条流只保留一条尚未换行的行缓冲并受 8 MiB 单行硬上限约束，超限在 join/`JSON.parse` 前抛 `REDACT_LINE_TOO_LONG` 并转双语 413），用仅保留最长 secret−1 字符尾部的 watcher 检查真实最终字节流中的跨帧敏感值，并为每帧脱敏字节记录一枚 SHA-256；`afterSecrets.found` 无论是否发生替换都检查：无任何替换且无残留则原样返回（`changed:false`），不写备份/暂存；仅跨帧存在、逐帧规则无命中的敏感值在全局检查中被检出时同样以双语 500「脱敏后仍检测到敏感值，已放弃」拒绝，原文件不动。第二遍重新异步解压、按同一 `redactFrame` 规则复算替换、核对摘要一致后逐帧异步重压，按 ≤1 MiB 目标合并；`flushStaging` 用 `Buffer.subarray` 按 `writeChunkBytes`（下限为 1）切片写入，单压缩帧 >1 MiB 也拆成多次 ≤1 MiB 的 `writeFile`，首片带原权限与 `wx`、后续 `a`；备份仍整份写原始文件，不受此项约束；不再构造整份 `redactedSegments`/`after`/`written`。回读校验（暂存一次、原子重命名后的日志一次）重新逐帧异步解压，核对帧数、总文本字节、每帧 SHA-256，并流式检查敏感值绝迹；先报文本不一致再报敏感值残留。累计输出上限按解压后的真实字节计：`loadFrame` 与回读都仅在 `remaining < 0` 时拒绝，`remaining === 0` 时以 `maxOutputLength: 1` 探测，零输出的合法空 zstd 帧通过并完整保留，任何正输出帧（哪怕 1 字节）仍按 `output-total` 拒绝（回读阶段则按写回校验失败处理）。帧数与行结构不变，备份、暂存校验后原子替换、失败清理、rename 后失败回滚、成功删备份、`backupResidual/backupError` 与报告字段语义保持；替换规则未变（仅逐帧字节处理改为无损）。CPU 成本因多遍异步校验高于旧同步版；单行 8 MiB 硬上限把跨帧拼装行的同步 join/`JSON.parse` 工作限制在有界单行内，峰值内存约为一整份压缩日志缓冲（≤64 MiB，回读前释放）＋单帧解压/脱敏缓冲＋≤1 MiB 写入块＋每条统计流至多一条 ≤8 MiB 未换行缓冲。真正畸形字节原样保留成功，但单行字节统计与 watcher 按 `StringDecoder` 的 U+FFFD 解码视图工作（大量 `0xFF` 各按 3 字节 U+FFFD 计，可能比原始字节更早触及 8 MiB 限额；含字面 U+FFFD 的敏感值遇真实非法字节可能保守 500，不泄漏）。具体逐帧处理同时见 [README.md](../README.md) 的脱敏摘要。

- **并发互斥与陈旧锁回收**：同一会话同一时刻只允许一个脱敏请求——进程内活跃集合 + `$DSH_HOME/state/dsh-session-purge/redact-locks/<小写 sessionId>.lock` 独占创建；第二个请求返回 409（中文 `reason` + 英文 `reasonEn`）。胜利者在成功或失败后由 `finally` 释放，释放仍校验自己的 `token`，不删新主人。锁文件含 `pid`/`acquiredAt`/`token`。陈旧判定只按 PID：有效 PID 存活则永不因年龄被抢；有效 PID 不存在则立即陈旧；损坏或没有可用 PID 的锁先给 5 秒新鲜写入窗口，过期后才可回收。回收按观察到的陈旧代隔离：有效锁用 `token:<token>`，损坏/无 token 用原文 SHA-256，取摘要为 guard key。guard 目录为 `<lock>.reclaim/`，文件名为确定性的 `<key>.<epoch>.guard`：回收者先把完整 JSON（`pid`、`epoch`、`guardToken`、`observed`）写唯一 temp，再 `link(temp, guardPath)` 原子发布，`EEXIST` 表示别人赢该 epoch。最高 epoch 的 owner PID 仍存活时其他回收者返回可重试 409；死 owner 的崩溃 guard 允许创建更高 epoch 接管；损坏/无法读取的 guard 返回带路径的 503。只有最高 epoch 且自己仍为最高者的回收者进入临界区，进入后重新读锁，仅当 identity 仍等于最初观察的陈旧代才 `rm`，随后以 `wx` 建自己的新锁；若普通请求抢先建了新锁，则不删对方、重读后按 409 结束。成功后清理该 key 的 guard 并尝试移除空目录；旧 token/损坏原文的 guard 不阻塞任何新代。兼容边界：guard 的原子发布依赖支持硬链接的文件系统（不支持时双语 500，不能自动回收）；死 PID 被无关活进程复用会保守返回 409 直至手动清理；损坏 guard 需手动清理；极端情况下持锁者写锁被暂停超过 5 秒的新鲜窗口仍属启发式边界。
- **资源上限与错误隔离**：默认 `REDACT_MAX_LOG_BYTES=64 MiB`、`REDACT_MAX_OUTPUT_BYTES=256 MiB`、`REDACT_MAX_FRAME_BYTES=32 MiB`、`REDACT_MAX_LINE_BYTES=8 MiB`、`REDACT_MAX_FRAMES=500000`、`REDACT_WRITE_CHUNK_BYTES=1 MiB`，均作为常量测试可见。超限在读取前（磁盘）或逐帧解压/替换/行统计边界（单帧与累计输出、单行 UTF-8 字节、帧数、结果日志大小）被拒绝：不进入完成态、原日志不变，备份或暂存若已创建则清理；孤立文件失败不抛整次请求错误而是该条报告有双语 `error`/`errorEn`，其它日志继续。合法但任一单行 >8 MiB 的日志被双语 413 拒绝（不是删除）；恰达累计输出上限后的合法空 zstd 帧被接受并保留。单文件磁盘上限仅凭 `stat` 预检即可零读取拒绝，行统计只保留一条有硬上限的未换行缓冲，暂存每次写入 ≤1 MiB；巨量输入不再因无上限占用或整文件同步 zstd 阻塞宿主。已知边界：真正非法 UTF-8 字节保留，但行计数与 watcher 按 U+FFFD 解码视图（见上）；即使未超限，异步两遍逐帧校验的 CPU 也高于旧同步实现。
- `secrets`：完整值（6–512 字符，至多 64 项）→ 掩码 `[REDACTED:xxxx…lenNN]`（保留前 4 位与总长）；6–8 位短值会泄露大半，建议改用 `prefixes` 或直接轮换；
- `prefixes`：已知前缀（4–32 位 `[A-Za-z0-9_-]`，至多 64 项），保留前缀、清除其后连续的字母/数字/`_`/`-`；
- 仅"运行中"拒绝（409）；对**当前在界面中打开（驻留）**的会话执行时对话框会给出警告（脱敏只改磁盘日志，界面可能仍显示旧内容），但不阻断——宿主不拦截（界面状态未验证）；
- 依赖 Node ≥ 24.9 的 zstd API（DSH 0.2.2 基线；脱敏不再做运行时降级）。

## 对话显示：自动展开与折叠（客户端）

- **范围**：只处理两类候选——带自身折叠控件的 Think 行（`[data-variant="think"][data-state]`），以及 standard/compact「工作明细」模式下非平铺的活跃步骤分组头（`[data-step-process]` 且无 `data-group-expanded-mode`，头部含 `[data-shimmer]`）。运行中（`preparing`/`running`，或分组头仍活跃）且折叠的候选自动展开；已结算（`ok`/`error`/`stopped`，或分组头不再活跃）且仍展开的候选，只有由插件展开、未被读者接管且原生设置允许时才自动折叠。历史行、读者已打开的行、宿主自行重置的行不触碰。工具卡片（`data-tool`、`data-sample`、`data-program-call`）不点击、不追踪；即使人造节点同时带工具标记和 Think/分组标记，也在收集与判定前拒绝。
- **手动与输入法优先**：点击或键盘激活候选自身的折叠控件才形成粘性手动接管，并立即释放归属；点击展开正文或链接不算。键盘焦点位于展开内容内时跳过折叠并释放归属。输入法组合期间暂缓一切自动点击，`compositionend` 后下一个宏任务补扫；未实际派发的点击不消耗额度。开关默认开启，以 `localStorage['dsh.session-purge.auto-disclosure']` 的 `'1'`/`'0'` 持久化，关闭后停止观察与自动点击，重新开启后继续尊重关闭期间的手动选择和组合状态。
- **只读遵循原生工作步骤设置**：通过可选的 `ctx.get('configForms')` 获取共享服务，只读订阅 `ui-chat` ConfigForm（不进入硬依赖 `inject`，不写回、不复制控件）。归一化对照 DSH 0.3.0-rc.4 的 `TranscriptViewPolicy`：`compact`/`standard`/`detailed`/`verbose` 原样采用，旧值 `normal`/`expanded` 按 `detailed`；Desktop 缺省 `standard`、Web 缺省 `detailed`；缺失/非法展示值用平台默认，收起时机只接受 `completion`/`next-input`，缺失/非法按 `completion`。仅当模式不是 `verbose` 且时机为 `completion` 时允许折叠。`autoDisclosureNativePolicy(section, desktop)` 返回 `{ mode, collapseTiming, collapseAllowed }`。
- **门控失败策略**：`configForms` 为 `null`/`undefined`，或 `get('ui-chat')` 返回未取得表单（`null`/`undefined`）时返回 `null`，插件保留旧行为；传入其他假值（如 `false`/`''`/`0`）或非空畸形服务、`get()`/属性访问抛错、非空表单缺 `getSnapshot` 时恒不允许折叠；`getSnapshot()` 抛错、`loading`、空快照、未知状态均不允许折叠。仅 `ready`/`unavailable` 使用快照 `value` 中最后已接受的值；`unavailable` 且从未接受值（`value === undefined`）时按平台默认。每个订阅者独立记录已见权限，只有有效允许值变化才通知运行时 `refresh()`，避免无关配置通知触发全量重扫。原生展示先乐观更新、再异步落 Host，而 ConfigForm 只反映已接受快照，因此回包前可能按旧值折叠一次，接受后立即按新值执行。
- **整轮运行期间只展开（0.5.49）**：原生 DOM 存在运行状态 `[data-chat-running="true"]`（含结算时短暂 `data-holding` 的占位）时，运行时不会派发任何自动折叠点击，已结算的插件拥有项继续保留在 `tracked`；新运行行/活跃组仍按串行调度展开。MutationObserver 监听该属性及子树变化，只在运行状态由真转假时把仍跟踪的项重新入队，再按原生策略折叠；策略禁止折叠或旧宿主没有该标记时，不会因每批无关 DOM 变更重排全部跟踪项。这样不会在输出仍增长时触发原生 `keepAboveClosing` 的半屏底部留白。`verbose`/`next-input` 下仍始终禁用折叠并保留归属；宿主自行重置写入 `aria-expanded=false` 时照常释放归属。`tracked` 只引用当前挂载 DOM，随手动接管、关闭重开、节点卸载或销毁释放。
- **串行调度与清理**：每个 `[data-chat-flow]` 列同时至多一个屏障，只由所属 `[data-conversation-scroll]` 的自身 `scrollend` 或 120 ms 一次性兜底释放；冷加载空列首批行到达时可重计一次，其它后到行/提交复用屏障不重置。任一次自动点击（展开或允许时的折叠）立即结束当前评估批，未评估候选留在 `pending`；任一 flow 存在点击屏障时全局禁止下一次自动点击。迟到的宿主折叠提交若命中仍处于 `closing` 的拥有项，从实际提交再起冷却；还有剩余尝试额度或最后一次折叠仍在 1 秒节流窗内时保留 `closing`，超过窗口的惰性重评释放。每项同一动作 1 秒间隔、最多 3 次派发尝试，成功展开重置折叠额度；节点移除立即释放。`stop()`/关闭开关清除屏障、队列和观察器，`dispose()` 另解除被动输入监听并清空跟踪。
- **兼容边界**：以上聊天 DOM 属性、分组头和 `data-chat-running` 均为宿主内部契约而非公开 API。宿主升级后可能静默跳过（不抛错、不影响删除/脱敏面板）；升级 DSH 后应运行完整测试并做真实页面烟测。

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
