# mcp-workspace-gateway-cf (v2.0 · 单人极简版)

**将 ChatGPT Dot 转为 Magpie 模型供应商**的极简单人 Cloudflare Workers 方案，供 Codex、DSH、OpenCode 等本地 Agent 客户端直接使用。

## v2.0 极简重构亮点（对比原复杂版）

- **1 个密钥打通全部**：只需在 Cloudflare 配 **1 个 `ACCESS_KEY` Secret**；同一密钥同时用于 ChatGPT OAuth 授权、Magpie 登录、`/status` 状态台与第三方反代 API，不再需要创建多 Dot 入口、手动启用、签发 `dbk_` 插件 Key 或设备注册。
- **7 个干净 MCP 工具**（原版 27 个）：砍掉实验工具、旧目录补丁、强回执死锁门禁与破甲提示词；收到 `work.ready` 直接 `claim_task(taskId)` 跳过前置轮询，**支持同会话同配置复用单子代理与增量上下文透传**（`auto` 主线程直答；指定型号首轮/切配新建单个零历史子代理，后续轮次仅增量续发 `prompt` 并省略未变的历史、系统指令与工具目录，同时对 `localTools` 做无损 TypeScript 精简签名，大幅消除主线程重复抄写）；`call_local_tool` 支持并发调用与内置 30 秒直接等待。
- **零反向 WebSocket**：本机插件通过纯 HTTPS 长轮询接入 Durable Object，无断连重连、无 55 秒心跳、无 2KB Attachment 限制，空闲自动休眠，**稳定运行在 Cloudflare 免费计划**。
- **原生适配 Codex / DSH / OpenCode**：自动处理 `developer` 消息、`input_text`、`<environment_context>`、本地秒回后台标题请求，并支持跨模型对话上下文衔接与按 `(会话, 目录)` 严格隔离。

- **不限制上下文与消息长度**：移除原版 64K 上下文、16KB 历史截断、64KB 回复与 128KB 工具返回截断限制；完整透传长上下文与长输出。
- **内置三协议反代接口（OpenAI 兼容 / OpenAI / Claude）**：无需 Magpie，也可直接配置 API Base URL 与密钥接入任意第三方客户端（Cherry Studio、Cline、Roo Code、LobeChat、Codex CLI、Claude Code、Anthropic/OpenAI SDK 等），支持 SSE 流式输出与多轮原生工具回调。

---

## 第三方客户端反代接口（支持 `ACCESS_KEY` 或 `/status` 生成的独立 `sk-dot-…` 密钥）

| 协议 | Base URL | 实际端点 | 鉴权方式 | 典型客户端 |
| :--- | :--- | :--- | :--- | :--- |
| **OpenAI 兼容** | `https://<域名>/v1`（或 `/openai-compatible/v1`） | `POST /v1/chat/completions`<br>`GET /v1/models` | `Authorization: Bearer <Key>` | Cherry Studio / Cline / LobeChat / OpenCode |
| **OpenAI 官方** | `https://<域名>/v1`（或 `/openai/v1`） | `POST /v1/responses`<br>`GET /v1/models` | `Authorization: Bearer <Key>` | Codex CLI / OpenAI Responses SDK |
| **Claude (Anthropic)** | `https://<域名>`（或 `/claude`） | `POST /v1/messages`<br>`POST /v1/messages/count_tokens` | `x-api-key: <Key>` 或 `Bearer <Key>` | Claude Code / Anthropic SDK / Cursor |

- **指定模型与推理强度**：模型填 `models.json` 中的型号（如 `gpt-6.3-astra`、`gpt-6.2-sol`、`gpt-auto`），无独立推理强度开关的客户端可直接用冒号简写（如 `gpt-6.3-astra:ultra`、`gpt-6.3-astra:persistent`）；第三方客户端传入未登记的型号名（如 `claude-sonnet-4-5`）时自动平滑回退到默认模型（可在 `/status` 或环境变量 `DEFAULT_MODEL` 指定）。
- **独立代理密钥**：在 `https://<域名>/status` 可一键随机生成或自定义 `sk-dot-…` 代理密钥，也可在 Cloudflare Secrets 中设置 `PROXY_API_KEY`（或直接复用 `ACCESS_KEY`）。

---

## 三步完成部署（免 Wrangler，纯网页操作）

### 第 1 步：生成唯一密钥（本机执行一次）

```powershell
npm run prepare:secrets
```

会在本机生成 `.local/cf-secrets.txt`（已 gitignore），记住其中的 `ACCESS_KEY`。

### Cloudflare 环境变量清单（仅保留以下 4 个，其中只有 1 个必填）

| 名称 | 类型 | 是否必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `ACCESS_KEY` | **Secret**（密钥） | **必填** | 唯一主密钥（至少 8 位），用于 OAuth 授权、Magpie 登录、`/status` 及默认反代鉴权 |
| `GATEWAY_ORIGIN` | 变量（Text） | 可选（推荐） | 你的自定义 HTTPS 域名，例如 `https://mcp.example.org`（留空则自动记忆首次访问域名） |
| `PROXY_API_KEY` | **Secret**（密钥） | 可选 | 第三方客户端独立代理密钥（不设则直接用 `ACCESS_KEY`，也可在 `/status` 网页一键生成） |
| `DEFAULT_MODEL` | 变量（Text） | 可选 | 第三方客户端传入未登记模型名时的默认回退模型，默认为 `auto` |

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
  context.js      同会话子代理增量复用判定 + 无损 TypeScript 精简工具签名
  proxy.js        OpenAI 兼容 / OpenAI Responses / Claude 三协议反代与 SSE 流式转发
  models.js       模型目录与推理强度解析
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
