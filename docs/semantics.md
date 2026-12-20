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

## 对话显示：自动展开与折叠

### 候选与决策

- 仅候选：`[data-variant="think"][data-state]` 的可折叠 Think 行；以及非平铺步骤分组 `[data-step-process]:not([data-group-expanded-mode])` 内 `button[data-process-activity][aria-expanded]`。任何带 `data-tool`、`data-sample`、`data-program-call` 的节点（包括人造重叠 Think/分组）在收集、读取和手动接管前都被拒绝；平铺组、历史/不可折叠行、其它工具或命令状态行不处理。
- Think 的 `data-state`：`preparing`/`running` 活跃，`ok`/`error`/`stopped` 已结算。分组用头部控件内是否有 `[data-shimmer]` 映射为活跃/已结算。控件 `aria-expanded` 必须严格 `'true'`/`'false'`；控制形状不符即释放归属。
- 活跃 + 收起 → `expand`；已结算 + 展开且 `owned:true` → `collapse`；其他 null。1 秒内同动作不重试，`attempts ≥3` 不再派发。只有实际 `click()` 成功返回计数（不抛错且控件非 disabled）；点击确认展开后重置计数，让后续折叠有独立预算。第三次后仍未确认即把节点加入弱引用 `exhausted` 并移除 `tracked`，此后该元素不再自动点击或取得归属，直到销毁/元素回收。

### 所有权与宿主提交

运行时用 `WeakSet readerOwned` 记录手动接管，`WeakSet exhausted` 记录耗尽，两个都不强引用 DOM。`tracked: Map<row, entry>` 仅保存当前可能需要后续动作的元素：

```
entry = { owned, awaitingExpand, attempts, lastAction, lastAttemptAt }
```

- 派发 expand 时 `awaitingExpand=true`；下一次读取若 `aria-expanded=true`，转为 `owned=true`、`attempts=0`；若宿主同步/迟到提交为 false，则保留等待（消耗尝试预算）。`owned` 的项在读取到 `aria-expanded=false` 时立即删除条目，视作宿主折叠/重置或我们折叠已提交。
- 派发 collapse 时保留 `owned`；同步或迟到提交 `aria-expanded=false` 后删除。第三次发出后仍未看到提交则进入 `exhausted` 并删除，不再重试。
- 行/控件失格、`readerOwned`、节点移出 DOM（含整棵包装移除）、插件 `dispose` 均释放条目。`stop`/关闭开关会清空全部 `tracked` 和 `pending`，不再保留关闭前的归属；被动监听仍持续记录手动/IME 状态。

### 触发、门控与交互

- `MutationObserver` 监听子树 childList 及属性 `data-state`、`data-expanded`、`aria-expanded`、`data-shimmer`、`data-group-expanded-mode`、`data-chat-running`、`data-variant`、`data-tool`、`data-sample`、`data-program-call`。增删节点、属性变化及被跟踪节点自身变化进入 `pending`，合并到一个微任务评估整批候选；原生策略变为允许时 `refresh()` 重排 `tracked`。无 `requestAnimationFrame`、轮询/冷却计时器、`scrollend` 或滚动位置读写；仅 IME 收尾使用一次宏任务。
- 整轮标记 `[data-chat-running="true"]`（含 `data-holding`）存在时任何折叠点击都被跳过，归属保留；`MutationObserver` 记录上一次状态，只在真→假转换时把所有 `tracked.keys()` 重新入队。旧宿主完全没有标记时按无运行期门控的旧行为在结算后折叠。该查询作用于整个运行时根节点，多聊天视图并存时属全局门控。
- 折叠前读取可选原生门控 `env.collapseAllowed()` 严格为 `true` 才行动。`startAutoDisclosure` 经 `autoDisclosureNativeGate(configForms)` 创建：`configForms` 缺失/null 或 `get('ui-chat')` 返回 null → `null` 表示旧宿主兼容、允许折叠；传入假值/畸形服务、getter 抛错、无 `getSnapshot` 等 → 恒拒绝。初始及每次原生订阅通知时读取快照：仅 `status==='ready'` 或 `'unavailable'` 可取 `value`；其它/抛错/畸形一律暂时 `false` 直到有效快照恢复。`autoDisclosureNativePolicy`：Desktop 缺省 `standard`、Web 缺省 `detailed`，`compact/standard/detailed/verbose` 原样，旧 `normal/expanded` 按 `detailed`；`collapseTiming` 仅认 `completion`/`next-input`，非法按 `completion`。仅 mode 非 `verbose` 且 timing 为 `completion` 时允许折叠。多个监听者共享一次原生 `subscribe`，仅有效权限变化时逐一通知（无监听时退订）；`runtime.refresh()` 只重排 `tracked`。原生设置界面先优化本地显示，共享表单在 Host 接受后更新，因此接受前可能按旧快照动作。
- 手动接管：捕获文档冒泡阶段的 `click` 与 `keydown`（`Enter`/`Space`）。目标必须位于候选自己的 disclosure header/row 或 `button[data-process-activity]`，且目标等于或包含于该候选实际控件；正文链接、附件、`stopPropagation` 的内部动作不算。命中则加入粘性 `readerOwned` 并释放条目。`autoClicking` 标志确保插件自己的合成点击不被当手动。
- 焦点：普通 Think 控件不预聚焦；点击任意控件后若活动焦点被宿主移动，立即尽量恢复先前焦点（`preventScroll`），无可恢复焦点则 blur。点击步骤组头前另以 `preventScroll` 预聚焦该按钮，使宿主 `onClick` 内的 `focus()` 不再滚动；恢复逻辑在 `finally`，宿主 handler 抛错也执行。正文已有键盘焦点时跳过折叠并释放归属。
- IME：`compositionstart` 置组合中，期间所有自动点击（及焦点移动）延后。`compositionend` 后仍保持调度阻塞，并用 `setTimeout(run, 0)` 一次性宏任务收尾，确保宿主/编辑器自身的 `compositionend` 处理结束后才重扫；浏览器可能在监听器之间执行微任务检查点，不能仅靠微任务。递增的组合代次令新组合、关闭/重新启用或销毁前埋下的旧任务失效。开关关闭期间的组合与手动状态由常驻被动监听记录。`dispose` 移除监听、断开观察器并清空全部状态。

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
