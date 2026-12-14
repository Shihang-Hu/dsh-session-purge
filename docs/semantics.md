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

逐帧解压 → 单遍替换 → 逐帧重压缩，帧数与行结构不变；所有完整值与前缀规则合成一次匹配，完整值优先于同位置的前缀、长值优先，后续规则不会扫描已插入的掩码，相同掩码（前 4 位与长度相同）的命中数累加；改写结果先写入同目录临时文件（沿用原文件权限）并完整校验（内容一致 + 敏感值绝迹 + 帧数一致），校验通过后以原子重命名替换原日志，再读回校验一次；重命名前失败原日志不动并清理临时文件与备份，重命名后校验失败则用备份恢复原日志（回滚失败会保留备份路径并报错）；**成功即删备份**。备份清理失败不回滚（避免把脱敏结果还原成明文）；报告 `backupResidual`/`backupError`，完成对话框也会列出未删除的备份路径；单文件失败不中断其余文件。

- 并发互斥：同一会话同一时刻只允许一个脱敏请求——进程内活跃集合 + `$DSH_HOME/state/dsh-session-purge/redact-locks/<小写 sessionId>.lock` 独占创建文件；第二个请求返回 409（中文 `reason` + 英文 `reasonEn`）。胜利者在成功或失败后由 `finally` 释放锁；锁文件含 `pid`/`acquiredAt`/`token`，释放时校验 token；持锁进程不存在或锁超过 30 分钟视为陈旧并回收；
- `secrets`：完整值（6–512 字符，至多 64 项）→ 掩码 `[REDACTED:xxxx…lenNN]`（保留前 4 位与总长）；6–8 位短值会泄露大半，建议改用 `prefixes` 或直接轮换；
- `prefixes`：已知前缀（4–32 位 `[A-Za-z0-9_-]`，至多 64 项），保留前缀、清除其后连续的字母/数字/`_`/`-`；
- 仅"运行中"拒绝（409）；对**当前在界面中打开（驻留）**的会话执行时对话框会给出警告（脱敏只改磁盘日志，界面可能仍显示旧内容），但不阻断——宿主不拦截（界面状态未验证）；
- 依赖 Node ≥ 24.9 的 zstd API（DSH 0.2.2 基线；脱敏不再做运行时降级）。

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
└── test/client.test.mjs  # 客户端半 headless 测试（bundle 契约 + 纯函数，无 DOM）
```

四个路由注册在 `ctx.connection.fetch`，由 DSH 统一执行 Host/Origin 校验、浏览器/API Peer 认证，并且只允许 owner Peer 调用；插件不再维护自己的 loopback/Origin 判断。

```
GET  /api/session-purge/list             → { ok, sessions: [...], housekeeping }（行含 workspaceId / workspace / headered；housekeeping 报告本次自动收尾的 checked / cleaned / removed / remaining / problems / retry，removed 是实际清掉残留的条数，retry 表示下次 /list 会再试）
POST /api/session-purge/delete           → { sessionId } → { ok, sessionId, deleted[], freedBytes, projRows, wsRefs, tempSweep[], tempSweepTotal, tempSweepErrors, live[], descendants[], cascadeTruncated, existed }；延迟收尾记录写入失败时另带 tombstoneError
POST /api/session-purge/delete-workspace → { workspaceId } → { ok, sessionId (=workspaceId), workspaceId, workspaceTitle, deleted[], failures[], freedBytes, projRows, wsRefs, tempSweep[], tempSweepTotal, tempSweepErrors, live[], workspaceRecordDeleted, cascadeTruncated }；部分失败时不删工作区记录，延迟收尾记录失败时另带 tombstoneError
POST /api/session-purge/redact           → { sessionId, secrets?, prefixes? } → { ok, sessionId, files[], changedFiles, totalReplacements, backupsResidual, failures }
```

错误响应（列表/删除/工作区/脱敏）为 `{ ok: false, reason, reasonEn }`：`reason` 为中文，`reasonEn` 为插件显式错误的英文版本（含记账/工作区问题明细）；非插件预期异常透传底层错误文本。脱敏报告的 `files[]` 条目失败时带 `errorEn`，未检测到帧时带 `noteEn`。锁文件位于 `$DSH_HOME/state/dsh-session-purge/redact-locks/`（每条会话一个 `.lock`），不属于会话语料。
