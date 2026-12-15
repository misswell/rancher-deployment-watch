# Rancher Deployment Watch

一个无需单独配置 Token 的 Chrome 扩展，用于集中查看多个 Rancher Cluster 中指定 Deployment 的状态。

## 功能

- 从当前 Rancher Deployment 页面一键添加，也可粘贴详情页地址
- 发现服务：直接浏览 Cluster 与 Deployment 列表，勾选后批量加入监控，不必逐个打开详情页；账号没有 Cluster 列表权限时，仍可从已监控项或当前标签页继续添加
- 支持每行一个地址批量添加，自动合并重复监控项
- 支持多个 Rancher 地址、多个 Cluster 和 Namespace
- 可按 Cluster、命名空间、Deployment、环境名称快速搜索
- 标准/全局/时间线视图切换；全局视图使用五列紧凑卡片展示更多 Deployment
- Cluster 和 Deployment 均可设置独立显示名称，清空后恢复原名称
- 标准与全局视图按最近一次状态变化时间排序：刚发生正常↔异常切换的 Deployment 排在最前面，变化时间相同时按最近一次转为正常的时间；卡片底部显示“就绪 X 分钟前”和“变化 X 分钟前”
- 历史时间线记录每次就绪与状态切换，支持按环境筛选和按正常时间、异常时间、分开排序或合并排序，左侧正常时间、右侧异常时间；筛选范围与排序方式会记住上一次的选择
- 可单独刷新某个 Cluster
- 显示期望/就绪/可用副本、Pod 状态、容器重启次数和镜像
- 通过 Deployment → ReplicaSet → Pod 所属关系过滤，避免共享标签的其他工作负载混入统计
- 自动判断正常、有风险、不可用、暂停和未知状态
- 5 秒至 10 分钟自动刷新；弹窗关闭后受 Chrome 限制，最短约 30 秒
- 扩展角标显示异常数量，支持只看异常
- 一键返回原 Rancher Deployment 页面
- 各监控项完成后立即更新，慢 Cluster 不会阻塞其他结果展示
- 全部暂停监控：不在内网或无网络时可一键暂停所有请求，保留上次状态、停止角标异常计数与异常通知，恢复后自动刷新
- 可选“保持登录”：将当前 Rancher `R_SESS` 会话 Cookie 设为约 30 天有效，关闭并重新打开浏览器后仍可继续监控
- 配置可导出为 JSON 文件，换浏览器或换电脑时导入，导入时可选合并或替换

## 安装

1. 打开 Chrome，在地址栏输入 `chrome://extensions/`。
2. 打开右上角的“开发者模式”。
3. 点击“加载已解压的扩展程序”。
4. 选择本目录 `rancher-deployment-watch`。
5. 将扩展固定到工具栏。

需要 Chrome 122 或更高版本。

也可以将发布包解压后，以相同方式选择解压目录。

## 使用

1. 先在 Chrome 中登录 Rancher。
2. 打开一个 Deployment 详情页，例如：

   ```text
   https://rancher.example.com/dashboard/c/<cluster-id>/explorer/apps.deployment/<namespace>/<deployment>#pods
   ```

3. 点击扩展图标，再点击“添加监控”。
4. 使用当前标签页，或每行粘贴一个详情页地址；可为这一批监控项填写环境名称。
5. Chrome 会请求访问该 Rancher 站点，授权后即可读取状态。

不想逐个打开 Deployment 详情页时，在“添加监控”里点击“浏览 Cluster 与 Deployment…”。弹窗会列出已授权站点（可用“用当前标签页”带入正在浏览的 Rancher 与 Cluster），选择 Cluster 后读取其中的 Deployment：默认隐藏 `kube-*`、`cattle-*`、`fleet-*` 等系统命名空间，可勾选“系统命名空间”展开；搜索框按命名空间或名称即时过滤，已监控的条目标记为“已监控”。可跨 Cluster 累积勾选，再点“添加到监控”一次性加入，重复项只会更新而不会新增。账号没有 Cluster 级 list 权限时，扩展会自动逐个命名空间读取，状态栏显示“按命名空间读取”。若站点未授权或读取失败，点“授权并重试”。

添加后可直接搜索 Cluster ID、命名空间或 Deployment。每个 Cluster 标题右侧提供独立刷新按钮，排查单一环境时无需等待其他 Cluster。

点击 Cluster 标题旁的“修改名称”可设置更易识别的显示名称。名称只保存在扩展本地，不会修改 Rancher 中的 Cluster。

Deployment 较多时切换到"全局"视图，可在同一屏查看五列紧凑状态卡片。点击"时间线"可查看历史记录：时间线工具栏可按环境筛选，默认显示全部环境；排序支持“正常时间”“异常时间”“分开排序”“合并排序”四种方式。分开排序会把正常记录和异常记录分组，分别按各自时间倒序；合并排序会把正常记录按正常时间、异常记录按异常时间合成一条时间线。环境范围与排序方式保存在本机扩展存储里，关闭弹窗或重启浏览器后再打开，工具栏仍沿用上一次的选择；被筛选的环境已从监控项里删除时会自动回到“全部环境”。每条记录左侧显示正常时间、右侧显示异常时间，点"打开 Rancher"可直接跳转。正常时间取该 Deployment 由异常转为正常的那一刻：优先用 Rancher 里 Available 条件最后一次切换的时间，该时间过期（早于上一个正常周期或晚于本次检查）时退回本次观测到恢复的时间；持续正常期间不刷新，请求失败导致的“未知”状态不算异常，恢复后仍保留原来的正常时间。异常时间取状态切换的时间；正常记录右侧显示“—”。标准模式和全局模式都按最近一次状态变化时间排序：Pod 由正常变异常、或由异常恢复正常，都会把该 Deployment 提到最前面，变化时间相同时再按最近一次转为正常的时间排序；卡片底部显示"就绪 X 分钟前"和"变化 X 分钟前"，尚未观察到就绪时间的监控项排在后面。标准模式下点击 Deployment 卡片底部的"改名"，可以设置便于识别的显示名称。选择 5、10 或 15 秒刷新时，弹窗打开期间会按所选间隔触发；若上一次仍未完成，会合并为下一次刷新以避免堆积请求。弹窗关闭后 Chrome 后台定时器最短约 30 秒。

不在内网或无网络时，点击顶部"暂停监控"可暂停所有 Rancher 请求。暂停期间：扩展图标显示 ⏸ 角标，弹窗顶部出现暂停提示，已有状态保持不变（不会被刷成"未知"），后台定时器与异常通知均停止。需要恢复时点击"继续监控"，扩展会立即刷新一次并重建定时器。暂停状态保存在本机，重启浏览器后仍然生效。

若 Rancher 登录会在关闭浏览器后失效，可点击顶部“保持登录”并授权 Cookie 权限。扩展只处理已添加且已授权站点的 `R_SESS` 会话 Cookie：当前会话与后续新登录会话会被设为约 30 天有效。它不会保存用户名或密码；Rancher 服务端过期、管理员撤销会话或用户主动退出仍会立即结束登录。关闭此功能后不再延长新会话，已有会话可在 Rancher 中主动退出。

点击顶部 ⚙ 打开“导出与导入配置”。导出会下载一个 JSON 文件，内容是监控项地址、环境与显示名称、Cluster 改名、刷新间隔、暂停状态和通知开关，不包含 Cookie、Token 或 Pod 状态结果，可以放心存档或分享给同事。文件是普通 JSON，也可以手工增删（每项至少要有 `url`）。

导入时选择该文件，弹窗会先显示识别到的监控项数量、涉及几个 Cluster 与几个站点，再选择方式：**合并**保留本机监控项，重复项以文件为准；**替换**先清空本机监控项，只保留文件内容。确认导入时才申请文件中出现的 Rancher 站点权限，拒绝授权不会改动本机配置；导入成功后立即刷新状态。“保持登录”与本机浏览器 Cookie 绑定，不随配置导出，也不会被导入覆盖。

```json
{
  "kind": "rancher-deployment-watch-config",
  "version": 1,
  "settings": { "refreshSeconds": 30, "viewMode": "standard" },
  "watches": [
    {
      "url": "https://rancher.example.com/dashboard/c/c-m-prod/explorer/apps.deployment/payments/api#pods",
      "environment": "生产环境",
      "label": "支付接口"
    }
  ]
}
```

## MCP（AI 运维）

扩展可以在本机提供一个 MCP Server，让 Codex、Claude Code、Cursor 这类支持 MCP 的 AI 客户端用自然语言查询 Rancher，并在用户逐次确认后执行重启、扩缩容、更新镜像、删除 Pod 等操作。

### 三层结构

```text
AI 客户端（Codex / Claude Code / Cursor）
   │ stdio
MCP Server（mcp/，每个客户端一个进程，可同时存在多个）
   │ 本机 Unix Socket / Windows 命名管道
Bridge Daemon（单例，127.0.0.1:17381/bridge，只监听本机回环）
   │ WebSocket
Chrome 扩展（Rancher 登录 Cookie 只在这里使用）
   │ Rancher API
Rancher / Kubernetes
```

- 扩展仍然是唯一发起 Rancher 请求的一方，Cookie 不离开浏览器。
- MCP Server 不含任何 Rancher 凭据，只把方法名和参数发给 Daemon。
- Daemon 只做转发与审计；多个 AI 客户端共用同一个扩展，互不影响。

### 安装

扩展本身不依赖 MCP，单独使用不受影响。需要 AI 运维时：

```bash
cd rancher-deployment-watch/mcp
npm install
npm link          # 可选：把 rancher-mcp 暴露到 PATH
```

也可以直接用绝对路径调用：`node <仓库>/mcp/bin/rancher-mcp.js mcp`。

### 初始化与配对

```bash
rancher-mcp init                       # 生成 256-bit 配对密钥，打印配置文件路径
rancher-mcp init --extension-id <id>    # 可选：绑定单个扩展 ID
```

把打印出来的密钥粘贴到扩展：**点弹窗右上角的 🤖 按钮（或 chrome://extensions 里的“扩展选项”）→ MCP 设置 → 配对密钥 → 保存密钥**，然后打开「启用 MCP」。

扩展设置页顶部内置同一套「接入指引（4 步）」，会按真实状态标出哪一步已完成（配对密钥、启用与本地连接授权、Bridge 连接），并给出 Codex / Claude Code / Cursor 三份可直接复制的客户端配置；同一页还列出连接状态含义与常见错误码的处理方式，不需要另外翻文档。

首次启用时按提示授予 `http://127.0.0.1/*` 的本地连接权限。扩展会在后台自动连接 Daemon，20 秒一次心跳，断线后按 1 秒 → 30 秒指数退避重连。

常用命令：

```bash
rancher-mcp bridge start        # 启动 Daemon（MCP Server 也会自动拉起）
rancher-mcp bridge status       # 查看 Daemon / 扩展连接 / MCP 客户端数量
rancher-mcp bridge logs         # 查看 Daemon 日志尾部
rancher-mcp bridge stop
rancher-mcp token rotate        # 轮换配对密钥，旧密钥立即失效
rancher-mcp token revoke        # 撤销配对
rancher-mcp config --show       # 查看配置（不含配对密钥）
rancher-mcp doctor              # 自检：配置权限、Socket、Daemon、扩展连接
rancher-mcp tools               # 列出全部工具
```

### AI 客户端配置

Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.rancher]
command = "rancher-mcp"
args = ["mcp"]
```

Claude Code：

```bash
claude mcp add rancher -- rancher-mcp mcp
```

或 `~/.claude.json`：

```json
{
  "mcpServers": {
    "rancher": {
      "command": "rancher-mcp",
      "args": ["mcp"]
    }
  }
}
```

Cursor（`~/.cursor/mcp.json`）：

```json
{
  "mcpServers": {
    "rancher": {
      "command": "rancher-mcp",
      "args": ["mcp"]
    }
  }
}
```

没有 `npm link` 时把 `command` 换成 `node`，`args` 换成 `["/绝对路径/mcp/bin/rancher-mcp.js", "mcp"]`。

### 权限分层

| 权限 | 默认 | 覆盖 |
|---|---|---|
| Read Only | 开启（不可关闭） | 站点、Cluster、Namespace、工作负载、Pod、Node、Service、Ingress、日志、Events、YAML、控制台跳转 |
| Operations | 关闭 | 重启、扩缩容、更新镜像、暂停/恢复、删除 Pod |
| Terminal Exec | 关闭 | 容器内命令执行与交互式终端 |

- 权限在扩展设置页与 Daemon 配置里各校验一次，AI 无法在对话里自称「已获授权」。
- 每个写操作都会弹出独立的审批窗口，显示站点、Cluster、Namespace、资源、当前值、目标值、风险等级和参数摘要；默认 120 秒过期。
- 审批与参数摘要绑定：确认后参数被换掉会直接拒绝。执行前重新读取 `resourceVersion`，资源已变化返回 `STALE_RESOURCE`。
- 不确定是否执行成功的写操作只查询状态，不会自动重发。

### 工具列表（按用途）

查询：`rancher_list_sites`、`rancher_get_site`、`rancher_list_clusters`、`rancher_get_cluster`、`rancher_list_namespaces`、`rancher_get_cluster_health`、`rancher_list_workloads`、`rancher_get_workload`、`rancher_list_deployments`、`rancher_list_statefulsets`、`rancher_list_daemonsets`、`rancher_list_jobs`、`rancher_list_cronjobs`、`rancher_get_rollout_status`、`rancher_get_rollout_history`、`rancher_list_pods`、`rancher_get_pod`、`rancher_list_containers`、`rancher_get_pod_conditions`、`rancher_get_pod_restart_history`、`rancher_get_pod_events`、`rancher_list_events`、`rancher_get_resource_events`、`rancher_get_recent_warning_events`、`rancher_list_nodes`、`rancher_get_node`、`rancher_get_node_metrics`、`rancher_list_services`、`rancher_list_ingresses`、`rancher_list_endpoints`、`rancher_get_resource_yaml`、`rancher_open_console`、`rancher_bridge_status`。

日志：`rancher_get_pod_logs`、`rancher_get_container_logs`、`rancher_get_previous_logs`、`rancher_get_recent_errors`（默认最近 200 行、最多 2000 行、默认 256 KiB，返回是否截断，并在扩展侧脱敏）。

运维：`rancher_restart_deployment`、`rancher_scale_deployment`、`rancher_update_deployment_image`、`rancher_pause_deployment`、`rancher_resume_deployment`、`rancher_delete_pod`、`rancher_get_operation_status`。

容器：`rancher_exec_command`、`rancher_exec_capabilities`、`rancher_terminal_start`、`rancher_terminal_write`、`rancher_terminal_read`、`rancher_terminal_resize`、`rancher_terminal_close`。

资源：`rancher://sites`、`rancher://sites/{siteId}/clusters`、`.../namespaces`、`.../deployments`、`.../pods`。

提示词：`rancher_diagnose_deployment`、`rancher_diagnose_pod`（按固定取证顺序，要求区分已确认事实、可能原因与未验证假设）。

所有工具只接受 `site_id`、`cluster_id`、`namespace`、资源名这类标识，不接受 URL、API 路径或其他未定义字段。

### 命令执行与终端

```text
rancher_exec_command: command 必须是数组，例如 ["df","-h"]
```

- 只允许诊断命令白名单（ls、df、free、top、ps、grep、netstat、curl 等）；
- 禁止 sh、bash、python 等 Shell 与解释器，禁止 `sh -c` 形式与 shell 元字符；
- 每次执行都需要扩展审批，默认超时 15 秒，输出上限 256 KiB，执行后写审计。

交互式终端（P4，非第一版阻塞项）使用 Kubernetes Pod Exec 子协议（v4.channel.k8s.io）。浏览器 WebSocket 无法升级或账号没有 exec 权限时返回 `UNSUPPORTED_FEATURE`，不会退化成 DOM 自动化点击。

### 错误码

`AUTH_EXPIRED`、`PERMISSION_DENIED`、`SITE_NOT_FOUND`、`CLUSTER_NOT_FOUND`、`NAMESPACE_NOT_FOUND`、`RESOURCE_NOT_FOUND`、`RATE_LIMITED`、`REQUEST_TIMEOUT`、`BRIDGE_DISCONNECTED`、`BRIDGE_UNPAIRED`、`INVALID_ARGUMENT`、`OPERATION_REJECTED`、`STALE_RESOURCE`、`UPSTREAM_ERROR`、`UNSUPPORTED_FEATURE`。

### MCP 常见问题

**返回 BRIDGE_DISCONNECTED**：按顺序检查 Chrome 是否启动、扩展是否启用、MCP 是否已配对、扩展是否获得本地连接权限、`rancher-mcp bridge status` 是否显示扩展已连接。

**返回 BRIDGE_UNPAIRED**：`rancher-mcp init` 后把新密钥粘贴到扩展设置页并保存，再点「重新连接」；轮换密钥后旧密钥立即失效。

**返回 PERMISSION_DENIED**：扩展设置页的 AI 权限里没有开启运维操作或 Terminal Exec，或者当前 Rancher 账号本身没有该资源的权限（Rancher RBAC 是最终权威）。

**日志里有敏感信息吗**：扩展在把日志交给 MCP 之前会脱敏 Authorization、Bearer、JWT、各类云密钥、连接串密码与私钥块；日志内容仍会进入当前 AI 客户端的上下文，客户端自身的上下文与数据处理规则不归扩展控制。

**扩展 ID 固定后怎么换**：首次配对成功后 Daemon 会把扩展 ID 写进配置文件，之后只接受同一个扩展。重新打包或换扩展后，执行 `rancher-mcp token rotate` 并把配置里的 `extensionId` 清空，再重新配对。

**Chrome 回收 Service Worker 后会不会断**：不会长期断。扩展在连接成功后每 20 秒发心跳，并靠 30 秒的 `chrome.alarms` 把被回收的 Service Worker 唤醒重连；`rancher-mcp bridge status` 显示 `reconnecting` 时等退避结束即可。心跳与重连只保证「尽快恢复」，所有请求仍然各自带超时。

**企业策略禁用扩展 WebSocket 怎么办**：默认桥接是 WebSocket（已在 Chrome 122+ 验证）。若浏览器策略或网络环境让 WebSocket 不可用，应改用 Chrome Native Messaging 作为桥接替代，而不是关闭浏览器安全机制；当前版本遇到无法升级的连接会返回 `UNSUPPORTED_FEATURE`，不会退回网页 DOM 自动化。

**写操作会不会重复执行**：不会。operationId 一次一用，审批带参数摘要与过期时间，执行前校验 resourceVersion，重复确认直接拒绝。

## 数据与权限

- 扩展不保存 Rancher 用户名、密码或 API Token。
- API 请求复用 Chrome 中已有的 Rancher 登录 Cookie；仅在用户主动开启“保持登录”时，通过可选 `cookies` 权限为 `R_SESS` 增加过期时间，Cookie 值不会写入扩展存储。
- 每个 Rancher 站点都在添加监控或发现服务授权时单独申请访问权限。
- 监控配置和最近结果仅保存在 `chrome.storage.local`。
- 导出的配置文件是纯 JSON，只含监控项地址与显示相关设置，不携带 Cookie 或 Token；导入时按文件内容重新申请站点访问权限。
- 扩展通过 Rancher Kubernetes 代理读取 Deployment 和 Pod：

  ```text
  /k8s/clusters/<cluster>/apis/apps/v1/namespaces/<namespace>/deployments/<name>
  /k8s/clusters/<cluster>/apis/apps/v1/namespaces/<namespace>/replicasets?labelSelector=...
  /k8s/clusters/<cluster>/api/v1/namespaces/<namespace>/pods?labelSelector=...
  ```

- 发现服务只在打开弹窗或切换 Cluster、点击重试时读取列表，不写入任何数据：

  ```text
  /v1/management.cattle.io.clusters（失败时回退 /k8s/clusters）
  /k8s/clusters/<cluster>/apis/apps/v1/deployments?limit=500[&continue=...]
  ```

  Cluster 级列表被拒绝或返回空响应时（Rancher 的项目级角色通常没有跨命名空间的 list 权限），会依次改用 Rancher 集合接口和逐个命名空间读取：

  ```text
  /k8s/clusters/<cluster>/v1/apps.deployment?page=1&max=500
  /k8s/clusters/<cluster>/v1/namespaces（失败时回退 /api/v1/namespaces?limit=500）
  /k8s/clusters/<cluster>/apis/apps/v1/namespaces/<namespace>/deployments?limit=500
  ```

  Rancher 的 Steve 列表把条目放在 `rows`、分页参数是 `page`/`max`，与 Kubernetes 的 `items`/`limit`/`continue` 不同，扩展两种都认。Cluster 级列表按 500 一页请求：实测请求 1000 时 Rancher 会返回空对象。

- MCP 相关数据也只留在本机：
  - 配对密钥保存在 `chrome.storage.local` 的独立键与 `~/Library/Application Support/rancher-mcp/config.json`（0600），不进入导出的配置文件；
  - Bridge Daemon 只监听 `127.0.0.1:17381`，校验 Origin、扩展 ID、Host 头与 HMAC 配对证明；IPC Socket 权限 0600、所在目录 0700；
  - 审计记录写在本机 `audit.jsonl`，只含时间、客户端名、工具名、站点/Cluster/Namespace/资源、审批状态与结果，不写 Cookie、Token、Secret 与日志正文；
  - MCP 请求不经过任何开发者服务器。

- Cluster 列表接口不可用时不会卡住发现服务：下拉框仍会列出本机已监控的 Cluster 和当前标签页里的 Cluster（从 `dashboard/c/<cluster>` 或 `k8s/clusters/<cluster>` 地址识别），状态栏与错误栏会写明每个接口各自的失败原因。发现服务标题旁显示当前构建版本，便于确认加载的是哪一版。

  状态栏会写明使用了哪种方式，例如“改用 Rancher 集合列表读取”或“改用按命名空间读取 12 个”；三条路径都不通时，错误提示会列出每一步失败的原因。

## 状态规则

- **正常**：期望、就绪、可用和已更新副本一致，并且所有 Pod 为 Running + Ready。
- **有风险**：仍有可用副本，但滚动更新未完成、部分 Pod 未 Ready 或副本不足。
- **不可用**：没有 Ready/Available 副本。
- **已暂停**：期望副本为 0。
- **未知**：网络失败、登录失效、权限不足或资源不存在。

## 常见问题

- **关闭浏览器后登录失效**：先登录 Rancher，再在扩展顶部开启“保持登录”。若仍失效，通常是 Rancher 服务端会话期限或管理员策略所致。
- **提示登录失效或无权限**：在同一 Chrome 中重新打开并登录 Rancher，然后点刷新。
- **无法访问 Rancher**：检查内网/VPN、HTTPS 证书以及 Chrome 给扩展的站点权限。
- **导入配置后状态为未知**：确认导入时需授权文件里出现的每个 Rancher 站点；已授权但登录失效或不在内网时，卡片同样显示未知，重新登录 Rancher 后刷新即可。
- **发现服务读不到 Cluster 或 Deployment**：当前账号需要 Deployment 的 list 权限。Cluster 级列表被拒绝时，扩展会退回逐个命名空间读取，状态栏显示“按命名空间读取”；Cluster 列表本身读不到时，下拉框仍会给出本机已监控和当前标签页里的 Cluster，可以直接继续添加。状态栏会写明用的是哪条读取路径，错误栏会列出每个接口各自的原因（无权限、未返回列表、超时）。仍不可用时点“授权并重试”，或改用粘贴地址添加，两种方式的监控效果一致。
- **一直找不到 Deployment**：确认地址是 Deployment 详情页，不是列表、Pod 或 StatefulSet 页面。
- **后台刷新不工作**：Chrome 可能会延迟休眠扩展的定时任务，重新打开弹窗会立即刷新。

## 开发验证

```bash
npm test                              # 扩展回归 + 协议 + 安全 + 桥接 + MCP 工具 + 端到端
cd mcp && npm install                 # 首次运行 MCP 测试前需要装依赖
node --check background.js
node --check popup.js
node --check lib/rancher.js
python3 -m json.tool manifest.json >/dev/null
node mcp/scripts/sync-shared.js       # 改了 lib/bridge-protocol.js 或 lib/redaction.js 后同步到 mcp/shared
```

`npm test` 覆盖的关键点：工具参数严格校验（拒绝未定义字段、URL 与 API 路径）、权限分层、审批绑定参数摘要与过期、resourceVersion 变化返回 `STALE_RESOURCE`、写操作只执行一次、日志脱敏、审计不含凭据、Daemon 与多个 MCP 客户端并发、扩展断线与心跳超时、真实的 Daemon 进程拉起与停止。

MCP 部分另有单元与端到端测试，全部使用本地 fixture，不连接任何真实集群：

```bash
node test/run-tests.js            # 全部套件（含 test/integration.test.js）
```

---

## 👨‍💻 作者的其他开源项目

**[MacPilot](https://github.com/misswell/MacPilot)** —— 开源 macOS 菜单栏效率工具箱（Swift 原生 · 零第三方依赖）：应用自动退出规则、BLE 靠近解锁、窗口切换器、剪贴板历史、平滑滚动、画中画、录屏、截图贴图等 11 合 1，Apple 公证签名，[免费下载](https://github.com/misswell/MacPilot/releases/latest)。觉得有用欢迎点个 Star ⭐
