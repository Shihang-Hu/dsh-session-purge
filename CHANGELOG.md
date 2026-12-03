# 变更记录

> 本记录自 0.3.4 起维护，更早版本的变更未录入。
> 每条只记录用户可见结论与兼容/破坏性说明；测试流水、逐轮设计论证与"本轮未做的项"见 git 历史与 README。

## 0.5.26 — 孤儿子代理与驻留提示；文档相对路由、搜索期组头、失败撤防

2026-12-04。只改客户端交互与文档，宿主删除/脱敏数据路径不变。

### 修复

- **孤儿子代理可见**：父会话已不存在的子代理（级联深度截断，或旧版本删除残留）此前被 `origin === 'subagent'` 过滤，面板看不到也无法单删。现在这类行以「孤儿子代理」标记列出、可单独删除；父会话仍在的子代理仍不列出（随父级联清理）。
- **驻留会话脱敏提示**：对"当前在界面中打开（驻留）"的会话执行脱敏时，对话框给出警告（脱敏只改磁盘日志，界面可能仍显示旧内容），但不阻断——宿主只拒运行中。
- **删除失败即撤防**：删除/删除工作区失败后恢复为「删除」，重试需重新两次点击；错误提示与 armed 状态不再同屏。
- **空态与错误不再同屏**：加载失败且无数据时只显示错误，不再同时显示"没有任何会话。"
- **搜索期间组头不可点**：搜索强制展开全部工作区时，组头折叠控件置为 inert（`aria-disabled`、移出 Tab 序），不再出现"点了没反应"。
- **路由改为文档相对**：四个 `/api/session-purge/*` 由 `document.baseURI` 解析，`publicUrl` 带路径前缀的反向代理部署不再 404（根部署行为不变）。
- **复制反馈定时器**：卸载时清理「已复制」定时器；复制指令反馈由 2 s 统一为 1.5 s。

### 文档

- README 已知限制更新：有 header 的孤儿子代理会被列出；脱敏对话框对驻留会话给出警告（不阻断）。

## 0.5.25 — 报告补全、可取消脱敏、对话框无障碍、插件管理器元数据

2026-12-04。只改客户端呈现/交互与包元数据，宿主删除/脱敏数据路径不变。

### 修复

- **删除摘要不再漏报"没删干净"**：工作区删除摘要补 `cascadeTruncated`（深层子代理未删）；单会话与工作区摘要都会在临时输出清扫达到文件/字节预算时提示 `budgetHit` 可能仍有残留；延迟收尾记录写入失败（`tombstoneError`）时提示下次打开面板可能仍需手动清理。
- **列表刷新竞态**：`/list` 请求加序号，删除后的自动刷新不会被更早的慢响应覆盖；删除进行中禁用刷新按钮。
- **脱敏等待可取消**：600 s 等待期间"取消"变为"取消等待"；放弃等待后对话框锁定重提并提示宿主可能仍在后台执行，避免超时后立即重复提交。
- **脱敏对话框无障碍**：`aria-labelledby` 标题、打开聚焦首个控件、Tab 焦点圈定、关闭把焦点还给触发按钮。

### 文档与元数据

- 新增 `locale/{en,zh}.json`（插件管理器标题/描述）与 `icon.svg`，补 `repository`/`homepage`/`bugs`/`author`。
- README 补全四个路由的响应字段（`housekeeping.checked/retry`、`tombstoneError`、`changedFiles`、workspace 的 `sessionId/live`），并注明 `files` 不含 `test/`，升级自检需在源码 clone 中运行。
- 测试 48→56：补布局守卫第二分支、脱敏写回校验回滚、损坏 tombstone、收尾重试、路由 400、跨 projectBucket 删除、legacy 回退枚举、`/list` 只收尾一次；覆盖率行 96.5% / 分支 78.5% / 函数 95.0%。

### 兼容

- 面向已安装的 `@deepseek-ai/dsh-desktop` 0.2.2-rc.5 逐触点复核（`sessionQuery`、`connection.fetch`、`sessions`、`sessionPersistence`、`storageDomain`、`workspaceRegistry`、`agents`、客户端槽位、主题 token），未发现破坏性漂移；删除/脱敏未在该版本上重新做端到端触发。

## 0.5.24 — 通知改为固定浮层；两击确认支持外部点击撤防

- 删除结果改为底部居中 `position: fixed` 浮层（portal 到 body），出现/清除都不改变设置页滚动高度；Esc / × / 15 s 关闭。
- 任意外部 `pointerdown`（另一行按钮、搜索、空白处）立即撤防；armed 按钮带 `data-session-purge-confirm` 标记，第二次点击照常执行。

## 0.5.23 — 删除后的残留下次打开面板自动收尾

- 成功删除（含级联、工作区成员）把 id 记入 `$DSH_HOME/storages/dsh-session-purge/tombstones.json`；下一个插件实例的首次 `/list` 先重跑删除管线，清掉宿主退出时补写的"仅缓存记账"行。`deletedAt < 实例启动时间` 是进程栅栏（本次进程删除的 id 不会自己回收）。
- `/list` 增加 `housekeeping { checked, cleaned, removed, remaining, problems, retry }`，客户端提示自动清理结果。
- 0.5.23 之前成功删除的历史残留没有 tombstone，升级后仍需手动清一次。

## 0.5.22 — 认证 Fetch 路由、sessionQuery 枚举、Node 24 基线

- 四个路由从 `ctx.webServer` 的 `/_dsh/...` 迁到 `ctx.connection.fetch` 的 `/api/session-purge/*`，由 DSH 统一做 Host/Origin 与 Peer 认证，插件删除自带的 origin/loopback 判断。
- 会话枚举与子代理图改用 `ctx.sessionQuery.listSessions()`（live-preferred corpus）；无该服务时回退 `sessions.list()` + `sessionPersistence.list()`。枚举不再读 `sessions.store`（驻留清理 `evictResident` 仍直接操作它）。
- 静态引入 Node 24.9 的 zstd API，删除运行时降级分支，`engines.node` 改 `>=24.9`。更新已安装副本后需重启客户端一次（HMR 不替换旧路由）。

## 0.5.21 — 移除侧栏会话菜单的永久删除入口

- 只剩"设置 → 会话清理"一个删除入口。原因：宿主仍驻留时，侧栏删除后的关闭 flush 可能把缓存行写回，入口与账目状态脱节。

## 0.5.20 — 工作区卡片间距 16→10px

## 0.5.19 — 确认删除时面板不再滚动

- 进入"确认删除"不再清空上一轮通知（通知行在列表上方，移除会改变滚动高度）；删除按钮标签 `nowrap`。

## 0.5.18 — 工作区头/会话行的留白与层级

- 组头 ≈57px、会话行 ≈52px；组间距 12→16px；长名称省略 + tooltip。

## 0.5.17 — 行操作区比例与复制反馈

- 操作区固定 72/56/72px；复制成功原地显示"已复制"1.5 s；补齐 hover 与 danger 状态。

## 0.5.16 — "复制 ID"改为独立按钮

## 0.5.15 — 移除面板"说明"按钮与长说明

## 0.5.14 — 语义配色与状态圆点

- 红只留给破坏性动作；"运行中"改蓝色；残留统一琥珀色，并修正不存在的 `--dsw-alias-state-warning-primary` token（此前一直落到兜底色）；徽标改为 5px 圆点。

## 0.5.13 — 工作区/会话行重排；同一位置两次点击删除

- 组头整块左侧折叠、默认全部收起、搜索时自动展开；会话行两行化；删除改为"同一位置两次点击"（Esc / 10 s 撤防）；补 `aria-expanded` 与键盘操作。

## 0.5.12 — 加固：备份残留、删除串行化、未命中语义、布局守卫、纯磁盘残留

- 脱敏完成视图列出未删除的备份路径；删除加 busy 串行守卫；筛选改"仅缓存记账"；`headered: false` 的纯磁盘残留可单独删；`existed` / `workspaceRecordDeleted` 如实报告；`sessionPersistence.stat().location` 布局 fail-closed（503）；宿主仍持有时提示重启。

## 0.5.11 — 接受 qq-bridge 会话 id

- `qqb-<字母数字>-<数字>-<32 位 hex>` 通过校验（QQ 聊天工作区）；模式仍只含字母数字/十六进制，无路径穿越。

## 0.5.10 — workspace.json 改写加 unit 版本头守卫

- 现有文件的 `unit` 头原样保留；异头文档拒绝改写并上报（DSH 0.2.1-rc.5 起整个单元的存储文档带 `{ name, version }` 头，改写坏会让工作区域打不开）。

## 0.5.9 — 工作区删除改为事务式（修复 workspace.json 悬空 ID）

- 优先 `workspaceRegistry.delete()`（pendingMutation 协议，进程中断可在下次启动恢复）；无该服务时降级路径写同样的标记，失败时回滚；归档/置顶集合改走 `unarchiveSession`/`unpinSession`；损坏注册表显式上报。
- 事故背景：直接改域会在"两次写盘之间退出"或之后任一次 registry 写回时留下悬空 order id，导致下次启动 workspace 域校验失败、侧栏工作区全部消失。

## 0.5.8 — DSH 0.2.1-rc.2 兼容性核查；陈旧 manifest 引用清理

- 逐触点对照新实现：服务面与磁盘布局未变；移除不存在的 `@deepseek-ai/dsh-client-runtime` 注入；TEMP 前缀补 `dsh-shell-`；确认 `dsh-acl-skill-*` 由 Windows ACL 沙箱在运行时创建。

## 0.5.7 — 性能：一次删除只读一次会话图；/list 体积测量改并发池

## 0.5.6 — 边界线对比度修复；冗余清理

- 卡片外框用 `border-l3`、分隔线用 `l2`；删除 `countFiles`/`countFile` 测试缝隙；`workspace.json` 读写集中为 `readWorkspaceRegistry`/`writeWorkspaceRegistry`，原子写单一实现。

## 0.5.5 — 去掉灰色底纹；重置指令加分号

## 0.5.4 — 工作区与会话并为单一容器卡片；重置指令两行化

## 0.5.3 — 重置指令收敛为白名单前缀；未分组弱化

## 0.5.2 — 重置指令简化为 `localStorage.clear();location.reload()`；筛选改分段控件

## 0.5.1 — 分组默认收起；视觉分层；指令块重构

## 0.5.0 — 工作区分组可折叠；"界面布局"设置卡片改为控制台指令

- 指令白名单与旧卡片一致，并顺带清理 ≤0.4.x 的 `dsh.session-purge.reset-layout-on-boot` 遗留键。

## 0.4.1 — 修复：删除工作区遗留 order 列表悬空 id（0.4.0 事故）

- 0.4.0 只删了记录与表条目，没清 `global.workspaceIds`；删除过工作区后 DSH 无法启动。现在与宿主 `deleteKnown()` 语义对齐：域表 + 域顺序列表 + 文件两层，事后四项验证。

## 0.4.0 — 按工作区分组与"删除工作区"

- 面板按工作区分组（组头显示名称/会话数/体积，中文排序，未分组殿后）；新增 delete-workspace 路由：先逐棵清成员会话（跨树去重、共享一次 TEMP 清扫），全部成功后才删工作区记录；运行中整体 409；部分失败保留工作区并报告 `failures[]`。

## 0.3.4 — 宿主半修复、冗余清理与客户端完善

- 脱敏：备份清理失败不再回滚（此前会把已脱敏文件还原成明文）；TEMP 内容归因清扫改为整棵级联一次；级联深度截断显式报告 `cascadeTruncated`；客户端请求加有界等待（删除 180 s / 脱敏 600 s）；脱敏逐文件隔离并汇总失败；`tempSweepTotal` 去重合计；对话框补掩码泄露提醒。

## 已评估、明确不做的项

- 侧栏会话行"永久删除"第二入口（0.5.21 移除后不再恢复）。
- 用 `sessionPersistence.stat().sizeBytes` 替代 `/list` 的目录体积测量（口径不同：stat 只算当前日志代，目录加总才是真实磁盘占用）。
- 裁剪 `report.live[]` / `parentSession` 等诊断字段（成本只有几十字节，有意保留）。
