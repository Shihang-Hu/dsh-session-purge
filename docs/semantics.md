# 删除、脱敏与对话显示语义

本文件是 README 的详细契约；与 README 摘要冲突时以代码和本文件为准。所有接入点均为未文档化的 DSH 内部实现，兼容基线为 0.3.0-rc.4。

## 删除

### 来源与顺序

```
sessionQuery.listSessions()            会话/运行态/子代理图的统一枚举（缺失时回退 sessions + persistence）
sessionProjectionCache                 header 校验后的标题/投影行
sessionPersistence.list()/stat()       面板尺寸快照与日志位置交叉校验
sessions / agents                      驻留对象 flush、存活 agent 占用判断
storageDomain session_projcache        投影缓存域（另做磁盘文件兜底）
storageDomain workspace / registry     工作区记录、归档/置顶集合
$DSH_HOME/sessions/<projectKey>/<id>/  会话日志目录
TEMP/dsh-{subprocess,spill,acl-skill,shell,workspace-changes}-*  工具输出临时目录
```

对每个会话（子代理先于父节点、广度优先、深度上限 `MAX_CASCADE_DEPTH=8`）：

1. 预检运行态：单个/工作区删除先检查整棵将被处理的树（工作区含全部成员及其子代理森林），有运行中即整体 409；不先删空闲子代。工作区优先调 `workspaceRegistry.delete()`，无该服务才降级写版本守卫文件并在失败时回滚。
2. `sessions.flush` 驻留对象；若仍有 agent 占有则不驱逐并在报告中标注驻留。符号链接和越出根目录的路径拒绝；用 `stat().location` 与待处理目录交叉校验，不符（含在 sessions 根外）以 503 拒绝。
3. 删日志目录并验证不存在，清理投影/工作区域与文件（含 pinned/archive 等引用），记录临时清扫；`purgeOne` 可重试幂等，目标本已不存在时 `existed:false` 且不谎报释放。
4. 写 tombstone 并 `ctx.emit('api-session/removed')` 通知刷新。工作区记录只有全部成员成功后才删；部分失败保留记录并报告 `failures[]`。

### Tombstone 与延迟收尾

- 成功删除把规范小写 id 记入 `$DSH_HOME/state/dsh-session-purge/tombstones.json`；旧版在 `$DSH_HOME/storages/dsh-session-purge/tombstones.json`，首次读取成功时迁移。原子写保留旧权限，损坏/读取失败保留原文件并报 `tombstoneError`（文件可读但写失败也报告）。
- 新插件实例首次 `/list` 先重放 `deletedAt < 实例启动时间` 的记录：仍运行则保留并报告；日志/记账/驻留都清洁时仅遗忘；否则重跑删除管线，宿主仍驻留则保留。本进程刚写入的新记录不会当次回收。列表响应 `housekeeping` 为 `{checked,cleaned,removed,remaining,problems,retry}`；`retry:true` 表示下次 `/list` 可再尝试（如服务未就绪/写回失败）。
- 纯磁盘残留：无 header/投影的目录仍列出（`headered:false`），可单删；父会话已不存在的孤儿子代理可列出单删。无法归属其它会话或父仍存在的子代理不直接列在面板。

### TEMP 清扫

- 目录名仅接受 `dsh-subprocess-*`、`dsh-spill-*`、`dsh-acl-skill-*`、`dsh-shell-*`、`dsh-workspace-changes-*`。以 latin1 读取普通文件并检查是否提及任一待删 id/变体；命中的整个目录删除，不区分子文件归属。符号链接跳过。
- 整棵树只扫描一次（跨级联去重）。单次纯扫描预算 `SWEEP_MAX_FILES=4000`、`SWEEP_MAX_TOTAL_BYTES=512 MiB`、深度 10、单文件 `>32 MiB` 跳过且不计预算；超预算设 `budgetHit:true` 并报告可能残留。目录不可删计入 `tempSweepErrors`，不让已完成的删除报 500。
- 进程内按 path+size+mtime 缓存完整文本，容量 32 MiB、TTL 60 秒；mtime 距今不足 2 秒的文件不缓存/不复用缓存，避免同时间戳内的改写被误判。每个递归目录写错/读失败跳过，继续其它目录。

### 已归档批量删除

纯客户端：范围固定为面板数据集中全部带「已归档」的会话，与搜索、筛选无关；按列表顺序逐条调用单会话 `/delete`，同一时刻一个请求，可在当前请求完成后停止。运行中的跳过并报告，驻留的照删；结果不是事务，分别计数已删、原本不存在、未处理、跳过与失败。无新路由。

## 脱敏

### 规则与输入

- 只拒绝运行中会话（409）；驻留界面只警告。输入 `secrets`（完整值 6–512 字符、至多 64 项，支持任意可编码为 UTF-8 的字符）与 `prefixes`（4–32 位 `[A-Za-z0-9_-]`、至多 64 项）。
- `secrets` 掩码形如 `[REDACTED:xxxx…lenNN]`（保留前 4 字符与总长度），6–8 位短值会泄露大半，建议改用前缀或轮换。前缀模式保留前缀本体，匹配其后至少一个 `[A-Za-z0-9_-]` 并替换为 `[REDACTED]`。
- 每次对一帧文本只做一次交替正则（长值/长前缀优先）；完整值在同位置优先于前缀；只处理原始帧文本，不回头扫描已插入掩码，相同掩码计数累加。日志按原文匹配，JSON 转义后的引号/反斜杠/换行不会匹配到原值。
- 仅在 `stat` 大小和读取后实际大小都不超过单日志上限时读取；空/无 zstd 帧的旧文件不改写，条目带 `note/noteEn`。真正畸形 UTF-8 字节原样保留，合法码点游程独立解码/替换/重编码；跨帧只存在的敏感值会被全局 watcher 检出并整份拒绝（500），不会误报无匹配。

### 上限与失败隔离

| 常量 | 默认 | 语义 |
|---|---:|---|
| `REDACT_MAX_LOG_BYTES` | 64 MiB | 输入文件大小与压缩后结果大小 |
| `REDACT_MAX_OUTPUT_BYTES` | 256 MiB | 累计解压原始字节与累计脱敏文本字节各自上限 |
| `REDACT_MAX_FRAME_BYTES` | 32 MiB | 单帧解压/脱敏输出 |
| `REDACT_MAX_LINE_BYTES` | 8 MiB | 每条逻辑行的 UTF-8 字节，原文/脱敏后分别计，跨帧拼装在 join/解析前检查 |
| `REDACT_MAX_FRAMES` | 500000 | 输入/回读帧数 |
| `REDACT_WRITE_CHUNK_BYTES` | 1 MiB | 暂存合并目标，也是单次 `writeFile` 严格上限 |

超限对单个文件返回双语 413 语义错误（条目 `error/errorEn`），原文件不动、其它文件继续。累计输出恰达上限后，合法空 zstd 帧仍保留；任何非空尾帧拒绝。所有解压/压缩均为 Node ≥24.9 原生异步 API。

### 两遍处理与写回

1. 逐帧异步解压第一遍：统计原始文本换行/JSON 解析失败、执行逐帧替换计数、计算每帧脱敏后字节的 SHA-256、更新全局 secret watcher（保留 `最长 secret - 1` 的跨块尾部）。行统计用 `StringDecoder`，超单行上限立即 413。
2. 若结构统计变化或最终文本仍有敏感值（含仅跨帧匹配）则拒绝且原文件不动；无任何替换时直接返回 `changed:false`，不建备份/暂存。
3. 有替换时先写同目录 `<file>.dsh-session-purge.bak` 原文备份，再逐帧重新解压、按同一无损规则复算并比较 SHA-256，逐帧压回 zstd 并分块写入唯一暂存 `<file>.<pid>.<time>.<rand>.dsh-session-purge.tmp`（首片 `wx` + 原权限，后续 `a`，每次写入 ≤ chunk 上限）。临时重压结果内存不保留整份日志。
4. 对暂存完整异步回读校验帧数/字节总量/每帧摘要/敏感值残留；重命名前失败只清理暂存与备份，原日志未动。通过后原子替换原日志并再次回读校验；替换后的校验失败从备份恢复原文件。回读失败若备份恢复也失败，错误指明保留备份路径。
5. 写回成功后删除备份；删除失败**不回滚**已脱敏文件，条目带 `backupResidual`（路径）和 `backupError`（原因）。摘要字段：`files[{file,changed,frames,bytesBefore,bytesAfter,replacements,note?,noteEn?,backupResidual?,backupError?,error?,errorEn?}]`、`changedFiles`、`totalReplacements`、`failures`、`backupsResidual`。
6. 内存约为一整份输入压缩缓冲（≤64 MiB，回读前释放）+ 单帧缓冲 + 最多一整条未换行行缓冲（≤8 MiB）+ 1 MiB 写入块；两遍解压/重压/回读比旧同步单遍更耗 CPU。强杀进程可能留下含明文 `.bak/.tmp`，不会自动清理。非法 UTF-8 字节保留时行统计/watcher 按 U+FFFD 解码视图工作，大量非法字节可能提前触发行上限。

### 并发锁

- 进程内 `activeRedactions` 集合 + 跨进程 `$DSH_HOME/state/dsh-session-purge/redact-locks/<小写 id>.lock`。内容 JSON 含 `pid`、`acquiredAt`、`token`；`wx` 独占创建，第二个并发请求 409。释放校验自身 token，不删除新主人。
- 活性只按 PID：记录的 PID 存活则锁即使很老也不可回收。PID 已死或无有效 PID（损坏/缺字段/无 token）的锁，后者需文件年龄超过 5 秒新鲜窗才可回收。
- 回收用按观察到的陈旧代隔离的 guard：有效锁 key 为 `token:<token>`，否则为原字节 SHA-256；guard 文件 `<lock>.reclaim/<key>.<epoch>.guard`，先写唯一临时 JSON 再 `link` 原子发布。并发回收同一代只有一个 epoch 赢家；活 guard 的 owner 仍存活时返回可重试 409，死 owner 的 guard 可被更高 epoch 接管，无法读取/冲突的 guard 返回 503。赢家进入后重新读锁并确认仍是观察到的陈旧代，才 `rm` 旧锁并以 `wx` 建新锁；迟到者绝不删除新锁。成功后清理该 key 的 guard 并尝试删空目录。硬链接不可用/损坏 guard 不能自动回收，需人工处理；PID 复用会保守阻止回收。

## 对话显示：只自动展开

### 候选与动作

- 仅两类候选：`[data-variant="think"][data-state]` 的可折叠 Think 行，以及非平铺 `[data-step-process]:not([data-group-expanded-mode])` 内 `button[data-process-activity][aria-expanded]`。任何带 `data-tool`、`data-sample`、`data-program-call` 的节点（含人造重叠 Think/分组）在收集、读取、手动接管前都被拒绝；历史/不可折叠行、平铺组、其它工具或命令行不处理。
- Think 的 `data-state`：`preparing`/`running` 为活跃，`ok`/`error`/`stopped` 为已结算；分组按头部控件内是否有 `[data-shimmer]` 区分活跃/已结算。控件 `aria-expanded` 必须严格为 `'true'`/`'false'`，形状不符即释放。
- 活跃 + 折叠 → `expand`；活跃 + 已展开、已结算、已接管或未知状态均不动作。每个新的展开请求首次派发前等待 **800 ms** 稳定窗（`AUTO_CLICK_SETTLE_MS`）；这是给新挂载视图中原生恢复滚动的让路，不读写原生跟进状态。请求到期后仍须通过连接、活跃、折叠、控件形状及手动归属检查才派发。实际派发后 1 秒内不重复（`lastAttemptAt` 间隔严格小于 1000 ms 时拒绝），`attempts ≥ 3` 不再派发；重试不再重复等稳定窗。
- **只展开，永不收起**：插件从不派发 `collapse`，没有归属阶段、整轮结束重排或折叠后冷却，不读取 `ui-chat`/`configForms` 偏好，也不依赖 `[data-chat-running]`。已结算行保持展开，何时最终收起由原生宿主按其工作步骤设置决定；插件不会抢回已被宿主收起的已结算行。运行中因此不会因插件折叠触发原生 `keepAboveClosing` 留白。

### 跟踪、确认与释放

- `tracked: Map<row, entry>` 保存等待稳定窗或宿主确认的展开请求，`entry = { attempts, lastAttemptAt, notBefore, timer }`。新请求首次进入时记录 `notBefore = 首次评估时刻 + 800 ms`；当次及窗口内的重复评估只保留同一个 `{ handle }` 计时令牌，到期前不会派发。只有实际派发（稳定窗已到、控件非 disabled 且 `control.click()` 调用本身未同步抛错）才增加 `attempts`、更新 `lastAttemptAt` 并计数；控件形状不符在派发前就被拒绝。真实浏览器中宿主事件处理器的异常由全局错误机制单独报告，不会从 `click()` 向外传播，因此仍计为已派发；`click()` 调用本身同步抛错则回滚预算。默认用 `setTimeout`/`clearTimeout`；单元测试可注入 `expandDelayMs`/`scheduleTimer`/`cancelTimer` 及虚拟时钟。
- 稳定计时器到期时先确认仍是 `tracked` 中同一 entry 与同一令牌，再清除 `entry.timer`、把该行放回 `pending` 并调度微任务重评；若时钟稍早则按剩余时间再等，若期间已取消/失格则不点击。重评派发后，同步提交 `aria-expanded=true` 立即确认并删除条目；异步/迟到提交在下一批确认并删除。若仍为 false，条目保留，后续 DOM 变更可按 1 秒节流重试；第三次仍未确认即加入弱引用 `exhausted` 并删除。只要之后（即使已过第三次）读到合法 `aria-expanded=true`，确认仍有效并清除 `exhausted` 与跟踪项；仍未确认的耗尽元素不再自动点击，直到实例销毁或元素被回收。
- 已确认或已展开的条目不再保留；若宿主之后在一个仍活跃的行上又将其折叠，下次读取视为全新请求，重新获得完整 800 ms 稳定窗与 3 次预算。活跃行若变为已结算/形状不符，立即删除条目，不再点击；非法 `aria-expanded` 也不会解除耗尽记忆。
- `WeakSet readerOwned` 记录读者手动接管；`WeakSet exhausted` 记录耗尽，均不强引用 DOM。节点移除（含整棵包装）、失格、工具标记、手动接管与 `dispose()` 均释放 `tracked`/`pending` 并取消其稳定计时。移除记录无条件按 `removedNodes` 释放候选，不检查节点在异步批量回调交付时是否已经重新连接；因此同一任务中先移除、后重挂同一节点时，旧计时由移除记录取消，添加记录再排入 `pending` 并在重评时建立完整的新 800 ms 窗。关闭开关清空待处理展开请求、计时与尝试计数，但被动监听继续记录手动选择，`readerOwned` 与耗尽弱记忆保留到销毁；重新开启只扫描当前挂载的活跃折叠候选并让每个新请求重新等待。`dispose()` 移除监听、断开观察器、清除全部计时并重置全部状态。

### 触发与交互

- `MutationObserver` 监听子树 childList 及属性 `data-state`、`data-expanded`、`aria-expanded`、`data-shimmer`、`data-group-expanded-mode`、`data-variant`、`data-tool`、`data-sample`、`data-program-call`。新增节点、被跟踪节点自身属性变化及其所在候选节点变化进入 `pending`，多个变更合并到一个微任务评估。不写 `scrollTop`，没有 `scroll`/`scrollend` 监听、`requestAnimationFrame` 轮询、冷却/轮询计时器、布局屏障或全局串行门禁；每个新请求至多一个一次性 800 ms 稳定计时，至多一个到期后的微任务重评。
- 手动接管：文档冒泡阶段的 `click` 与 `keydown`（`Enter`/`Space`/`Spacebar`），目标须位于候选自己的 disclosure header/row 或 `button[data-process-activity]`，且等于或包含于该候选实际控件；正文链接、附件、内部阻止冒泡的按钮、无关点击与空白处点击不算。命中后加入粘性 `readerOwned`、取消任何已排定计时并释放跟踪。`autoClicking` 标志确保插件自己的合成点击不算手动。
- 焦点：普通 Think 控件不预聚焦；稳定计时到期后实际点击步骤组头前，以 `focus({preventScroll:true})` 预聚焦该按钮，使宿主 `onClick` 内无条件 `focus()` 不再滚动。任何自动点击若移动了原阅读焦点，或宿主 handler 抛错，都在 `finally` 中以 `preventScroll` 恢复原焦点；无有效原件时 blur。
- IME：捕获 `compositionstart`/`compositionend`。组合期间阻塞所有自动点击及焦点移动；稳定窗在组合期间到期只清计时并留在 `pending`，不点击也不移焦。结束后仍保持阻塞，浏览器中用一次性 `setTimeout(run, 0)` 宏任务重扫（无定时器环境依次回退微任务/同步），确保宿主/编辑器自己的 `compositionend` 处理先完成，避免在监听器之间的微任务检查点抢跑。递增代次使新组合、关闭/重开或销毁前的旧任务失效。

## 目录与接口

```
lib/index.js         宿主：删除/脱敏/锁
lib/client.js        客户端：面板/脱敏对话框/自动展开运行时
locale/{en,zh}.json  标题与描述
docs/semantics*.md   本契约
test/                宿主与客户端 Node 测试
scripts/self-check.mjs  包表面、元数据、文档计数
```

四个路由注册在 `ctx.connection.fetch`（由 DSH 做认证与来源校验，仅 owner Peer）：

```
GET  /api/session-purge/list             → { ok, sessions[], housekeeping }
POST /api/session-purge/delete           { sessionId } → 报告（deleted[],freedBytes,projRows,wsRefs,tempSweep[],tempSweepTotal,tempSweepErrors,live[],descendants[],cascadeTruncated,existed,tombstoneError?）
POST /api/session-purge/delete-workspace { workspaceId } → 报告（deleted[],failures[],freedBytes,...,workspaceRecordDeleted,cascadeTruncated,tombstoneError?）
POST /api/session-purge/redact           { sessionId, secrets?, prefixes? } → { ok, sessionId, files[], changedFiles, totalReplacements, backupsResidual, failures }
```

错误响应 `{ ok:false, reason, reasonEn }`；`reason` 中文、`reasonEn` 为该插件显式错误的英文版，非预期异常透传为 500。路由对 id 做小写规范化和格式校验（UUID、`session-<uuid>`、`qqb-p-<QQ>-<hex32>`），工作区 id 限 200 字符且不含换行。锁/guard 属于状态目录，不属于会话数据。
