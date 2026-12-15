# mcp-workspace-gateway-cf · Cloudflare Workers 独立版

完全运行在 **Cloudflare Workers + 单例 SQLite Durable Object** 上的 `mcp-workspace-gateway` 与配套 **Magpie Dot Bridge** 插件。

本项目已独立拆分，与原克隆仓库的 Git 完全隔离，无需 VPS、Docker、Nginx、TLS 证书维护或国内代理。

## 核心能力（完整保留）
- **27 项公共 MCP 工具与原 Schema 零差异**（Dot 无需刷新 MCP，支持 Legacy 与 `2026-07-28` 双协议）。
- **内置单所有者 OAuth 2.1 + PKCE S256**、多 Dot 独立 `mcp_...` 入口与安全切换（`/admin#dots`）。
- **反向 WSS 设备通道 + 边缘自动心跳休眠**：本机插件每 20 秒发 JSON-RPC `ping`，由 Cloudflare 边缘自动回复 `pong`，**不唤醒 Durable Object**，可稳定跑在 Cloudflare Free 免费计划。
- **插件 Key (`dbk_...`) 自动注册**、客户端原生工具名称隔离（`local_agent__`）与结果账本。
- **MCP Events `work.ready` Webhook**：Cloudflare 全球边缘直连 `chatgpt.com`/`openai.com`，AES-256-GCM 加密订阅，失败由 DO `alarm()` 自动指数退避重试。
- **16 KB 全局分段落盘拦截**、Execution Protocol v1 严格模型/强度协商、活跃会话试运行及 PBKDF2 独立管理台密码。

---

## 手动部署（三种方式任选，均支持零 Wrangler）

先在本项目目录安装依赖并生成初始密钥：

```bash
npm install
npm run prepare:secrets
```

> 密钥保存在本机 `.local/cf-secrets.txt`（已在 `.gitignore` 中忽略，**切勿提交到 Git 或发给模型**）。

---

### 方式一：Cloudflare 网页端直连 Git（推荐，无需本机装/登录 Wrangler）

1. 将本目录推送到你自己的 **GitHub / GitLab 私有仓库**（已初始化独立 Git 仓库，不受原上游影响）。
2. 登录 **Cloudflare Dashboard → Compute (Workers) → Workers & Pages → Create → Import a repository**，选择你的仓库并直接部署（云端会自动读取 [wrangler.toml](wrangler.toml) 完成构建与 SQLite DO 迁移）。
3. 进入该 Worker 的 **Settings → Variables and Secrets**，添加两个 **Secret**（值取自 `.local/cf-secrets.txt`）：
   - `EVENT_KEY`
   - `OWNER_LOGIN_HASH`（也可改填明文 `OWNER_LOGIN_CODE`，Worker 会自动计算哈希）
4. 在 **Settings → Domains & Routes** 添加自定义域名（如 `mcp.example.org`），再把 **Variables** 中的 `GATEWAY_ORIGIN` 改为 `https://mcp.example.org`。

---

### 方式二：零 Wrangler 纯 HTTP API 一键上传（无需推 Git、无需 Wrangler 登录）

1. 在 Cloudflare 控制台 **My Profile → API Tokens** 创建一个带 **Workers Scripts: Edit** 权限的 Token，并记下你的 **Account ID**。
2. 打包单文件 Worker 并直接通过官方 REST API 上传（脚本会自动读取 `.local/cf-secrets.txt` 并仅在首次部署时附带 `v1` SQLite DO 迁移）：

```powershell
# PowerShell 示例：
$env:CF_ACCOUNT_ID="你的AccountID"
$env:CF_API_TOKEN="你的APIToken"
$env:GATEWAY_ORIGIN="https://mcp.example.org"   # 若先用 workers.dev 测试可留空

npm run build:worker
npm run deploy:api
```

3. 上传成功后，在 Cloudflare 网页控制台为 `mcp-workspace-gateway` 绑定自定义域名即可。

---

### 方式三：使用 Wrangler CLI

```bash
npx wrangler login
# （可选）编辑 wrangler.toml 填写 routes 自定义域名与 GATEWAY_ORIGIN
npm run cf:deploy
npx wrangler secret put EVENT_KEY
npx wrangler secret put OWNER_LOGIN_HASH
```

---

## 上线后初始化与插件安装

1. **检查服务**：访问 `https://<你的域名>/health`，确认返回 `"runtime":"cloudflare-workers"`。
2. **首次登录管理台**：打开 `https://<你的域名>/admin`，输入 `.local/cf-secrets.txt` 中的 `OWNER_LOGIN_CODE` 登录，随后进入 **安全与策略** 设置 12 位以上独立管理密码。
3. **接入 Dot**：
   - 在 **Dot 接入**（`/admin#dots`）新建入口并复制一次性 `mcp_...` 授权码；
   - 在 ChatGPT / Dot 中添加 MCP `https://<你的域名>/mcp`，在浏览器授权页粘贴 `mcp_...` 码，确认加载 `call_local_tool` / `get_local_tool_result` 并订阅一次 `work.ready`；
   - 回到管理台刷新并点击 **设为当前执行**。
4. **签发插件 Key 并安装本机插件**：
   - 在 **设备与 Key**（`/admin#devices`）创建插件 Key，复制 `https://<你的域名> | dbk_...`；
   - 构建并加载已适配 Cloudflare 边缘心跳休眠的便携插件：
     ```bash
     npm run plugin:build
     magpie plugin add ./.local/portable/dot-bridge/index.mjs
     ```
   - 在 Magpie 中登录 **Dot Bridge** 粘贴连接串，发 `/dot status` 验证设备在线。

---

## 目录说明

```text
src/                Cloudflare Workers 入口 (worker.js)、DO 适配层与 27 项 MCP 业务模块
magpie-dot-bridge/  独立 Magpie 本机插件（支持 DO 边缘心跳休眠）
deploy/             密钥生成 (prepare-cf.js)、单文件打包 (build-worker.js)、纯 API 上传 (upload-cf-api.js)
docs/               多 Dot 操作手册
wrangler.toml       Cloudflare Workers + SQLite Durable Object 声明（供 Git 构建与 Wrangler 使用）
```
