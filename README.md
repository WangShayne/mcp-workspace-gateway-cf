# mcp-workspace-gateway-cf (v2.0 · 单人极简版)

**将 ChatGPT Dot 转为 Magpie 模型供应商**的极简单人 Cloudflare Workers 方案，供 Codex、DSH、OpenCode 等本地 Agent 客户端直接使用。

## v2.0 极简重构亮点（对比原复杂版）

- **1 个密钥打通全部**：只需在 Cloudflare 配 **1 个 `ACCESS_KEY` Secret**（兼容保留原有 `OWNER_LOGIN_HASH`）；同一密钥同时用于 ChatGPT OAuth 授权、Magpie 登录与 `/status` 状态台，不再需要创建多 Dot 入口、手动启用、签发 `dbk_` 插件 Key 或设备注册。
- **7 个干净 MCP 工具**（原版 27 个）：砍掉实验工具、旧目录补丁、强回执死锁门禁与破甲提示词；**完整保留通过零历史并行双子代理指定模型与推理强度**（`auto` 主线程直答，指定具体型号时由主线程做 MCP 代理并原生拉起匹配 `model` / `reasoning_effort` 的子代理执行）；`call_local_tool` 内置 30 秒直接等待，绝大多数本地操作 **1 轮调用直接拿结果**。
- **零反向 WebSocket**：本机插件通过纯 HTTPS 长轮询接入 Durable Object，无断连重连、无 55 秒心跳、无 2KB Attachment 限制，空闲自动休眠，**稳定运行在 Cloudflare 免费计划**。
- **原生适配 Codex / DSH / OpenCode**：自动处理 `developer` 消息、`input_text`、`<environment_context>`、本地秒回后台标题请求，并支持跨模型对话上下文衔接与按 `(会话, 目录)` 严格隔离。

---

## 三步完成部署（免 Wrangler，纯网页操作）

### 第 1 步：生成唯一密钥（本机执行一次）

```powershell
npm run prepare:secrets
```

会在本机生成 `.local/cf-secrets.txt`（已 gitignore），记住其中的 `ACCESS_KEY`。
> 如果你此前已在 Cloudflare Workers 配置过 `OWNER_LOGIN_HASH`，无需重新配置，直接用之前 `.local/cf-secrets.txt` 里的 `OWNER_LOGIN_CODE` 当作 `ACCESS_KEY` 即可无缝升级！

### 第 2 步：部署到 Cloudflare Workers

- **方式 A（推荐，Cloudflare 网页连 Git 自动部署）**：
  1. Cloudflare Dashboard → **Workers & Pages → Create → Import a repository** 导入本仓库。
  2. 部署后进入 **Settings → Variables and Secrets**，添加 1 个 **Type = Secret** 的变量：`ACCESS_KEY`。
  3. 在 **Settings → Domains & Routes** 绑定你的自定义域名（如 `mcp.example.org`），并在 Variables 里把 `GATEWAY_ORIGIN` 设为 `https://mcp.example.org`。

- **方式 B（纯 HTTP API 上传，不推 Git、不用 Wrangler）**：
  ```powershell
  $env:CF_ACCOUNT_ID="你的AccountID"
  $env:CF_API_TOKEN="你的APIToken"
  $env:GATEWAY_ORIGIN="https://mcp.example.org"
  npm run build:worker
  npm run deploy:api
  ```

### 第 3 步：连接 ChatGPT Dot 与本机 Magpie

1. **连接 ChatGPT Dot**：
   - 在 ChatGPT / Dot 中添加（或刷新重新连接）自定义 MCP：`https://mcp.example.org/mcp`；
   - 在弹出的浏览器授权页输入 **`ACCESS_KEY`** 确认授权（授权完立即生效，**不需要再去后台点启用**）；
   - 打开 `https://mcp.example.org/status`（用 `ACCESS_KEY` 登录），点击 **「复制给 Dot 的监听指令」** 发给 Dot，确认 `gateway_status` 正常并订阅一次 `work.ready`。
2. **安装并登录本机 Magpie 插件**：
   ```powershell
   npm run plugin:build
   magpie plugin add ./.local/portable/dot-bridge/index.mjs
   ```
   在 Magpie 中选择 **Dot Bridge → 登录**，粘贴：`https://mcp.example.org | 你的ACCESS_KEY`。
   发 `/dot status` 看到 **OAuth 已授权** + **`work.ready` 已订阅** 后，即可在 Codex / DSH / OpenCode 直接开聊。

---

## 目录结构（共 6 个核心源码文件）

```text
src/
  worker.js       Cloudflare Worker + 单例 DO（OAuth 2.1 + 7 个 MCP 工具 + Webhook + HTTP 桥接）
  protocol.js     Legacy & 2026-07-28 双协议 MCP 适配
  cf-sqlite.js    DO SQLite 轻量封装
  status.html     单页状态与诊断台 (/status)
magpie-dot-bridge/
  index.mjs       零依赖 Magpie 供应商插件（Codex/DSH 兼容 + 原生工具映射 + 长轮询保活）
  sessions.mjs    本机会话隔离与状态库
  models.json     模型与推理强度清单
  build.mjs       便携插件构建脚本
deploy/
  prepare-cf.js   生成唯一 ACCESS_KEY
  build-worker.js 零 Wrangler 单文件打包 (dist/worker.mjs)
  upload-cf-api.js 纯 REST API 上传脚本
```
