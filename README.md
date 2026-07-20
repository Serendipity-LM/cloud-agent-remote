# Cloud Agent Remote

一个自托管的 Android 编码 Agent 远程工作台：Codex 或 OpenCode 与代码仓库运行在你自己的云服务器，手机只安装 APK 并通过 HTTPS/WebSocket 操作会话。

> 这是独立第三方项目，不隶属于 OpenAI。Codex app-server 当前仍是实验接口，升级 CLI 前应执行协议检查和回归测试。

## 已实现的 MVP

- Android APK：React + Capacitor，无需 Xcode。
- GitHub Actions 自动构建可安装的 Debug APK。
- TypeScript/Node.js 云端网关，管理本机 loopback Codex app-server 或 OpenCode headless server。
- 项目绑定可插拔 backend；当前支持 Codex 与 OpenCode，后续 Agent 可独立适配。
- 长期 Bearer Token 只用于 HTTPS API；WebSocket 使用 60 秒、单次消费票据。
- 服务端项目白名单，手机不能指定任意 `cwd`。
- Codex 与 OpenCode 会话列表、新建、恢复、删除和历史消息；Codex 的“删除”使用归档语义，OpenCode 会永久删除会话。
- 流式回复、运行中 steer、interrupt；切换会话时原会话继续在后台运行，输出按 thread ID 隔离。
- 命令执行和文件修改审批；开发机可通过后端配置显式启用免审批高权限模式。
- 默认情况下服务端强制敏感操作人工审批；Codex 使用 `workspace-write`，OpenCode 默认拒绝内置网络工具。
- 消息可附带最多 4 个图片或视频；OpenCode 根据 `OPENCODE_OCR_MODELS` 统一决定图片和视频走原生多模态输入还是本地 OCR 回退，Codex 图片作为视觉输入、视频作为工作区文件交给 Agent 工具处理。
- Docker Compose + Caddy 自动 HTTPS 部署。
- TypeScript 后端/前端测试与 CI。

当前支持 JPEG、PNG、GIF、WebP（单个不超过 10 MB）以及 MP4、MOV、WebM（单个不超过 50 MB）。未列入 `OPENCODE_OCR_MODELS` 的 OpenCode 模型会收到 SDK `file` part，所选 provider 和模型须原生支持对应的图片或视频输入；列入该配置的模型只收到本地 OCR 文字。视频按 `max(1 秒, 视频时长 / 300)` 的间隔在全片均匀采样，最多生成 300 个低清候选帧，选出代表时间点后再从原视频抽取高清 PNG 交给 Tesseract。Codex app-server 当前没有视频输入类型，因此 Codex 视频不会直接进入模型视觉上下文。语音、Git diff 工作台、推送通知、二维码配对和多用户隔离尚未实现。

“记住访问码”当前使用 Capacitor WebView 的本地存储，不等同于 Android Keystore。默认不要勾选；完成 Keystore 集成前，只建议在自己控制的手机上使用。

## 架构

```text
Android APK / Browser
        │ HTTPS API：长期访问码
        │ WSS：一次性短期票据
        ▼
TypeScript Gateway
  ├─ 项目 allowlist
  ├─ 统一 JSON-RPC method allowlist
  ├─ cwd / sandbox / approval 参数重写
  └─ thread 归属跟踪
        │ loopback + 独立上游凭证
        ▼
Agent backend adapter
  ├─ Codex app-server (WebSocket)
  └─ OpenCode server (HTTP + SSE)
        ▼
云端代码仓库、Git 凭证、模型 Provider 凭证
```

不要把 `codex app-server` 或 `opencode serve` 端口直接暴露到公网。它们必须只监听 loopback，外部网络只能进入 TypeScript Gateway。

## 云服务器快速部署

要求：一台 Linux 云主机、Docker、Docker Compose、一个指向云主机的域名，以及所选 backend/model 对应的凭证。

### 1. 准备配置

```bash
cp .env.example .env
cp config.example.json config.json

openssl rand -hex 32
```

将生成值写入 `.env` 的 `CCR_ACCESS_TOKEN`，设置 `DOMAIN`。不要把 `.env` 或 `config.json` 提交到 Git。

ip生成域名
```bash
PUBLIC_IP=121.43.50.107
FREE_DOMAIN="${PUBLIC_IP//./-}.sslip.io"
echo "$FREE_DOMAIN"
getent hosts "$FREE_DOMAIN"
sed -i "s/^DOMAIN=.*/DOMAIN=${FREE_DOMAIN}/" .env
```

Codex 与 OpenCode 使用彼此独立的 Provider 配置。例如：

```dotenv
CODEX_BASE_URL=https://api.openai.com/v1
CODEX_API_KEY=sk-codex-...
CODEX_MODELS=gpt-5.4
CODEX_DEFAULT_MODEL=gpt-5.4

OPENCODE_BASE_URL=https://llm.example.com/v1
OPENCODE_API_KEY=sk-opencode-...
OPENCODE_PROVIDER_ID=custom
OPENCODE_PROVIDER_NAME=My LLM Gateway
OPENCODE_MODELS=qwen3-coder-plus,deepseek-chat
OPENCODE_DEFAULT_MODEL=qwen3-coder-plus
```

不使用的 backend 可以将对应变量留空。不要在两个 backend 之间复用同一个变量名；Key 与模型服务订阅的计费边界由各自 Provider 决定。

### 2. 准备工作区

```bash
sudo mkdir -p /srv/codex-workspaces
sudo chown -R 1000:1000 /srv/codex-workspaces

git clone https://github.com/you/your-project.git \
  /srv/codex-workspaces/my-project
```

编辑 `config.json`：

```json
{
  "listen": ":8787",
  "access_token": "overridden-by-CCR_ACCESS_TOKEN",
  "web_dir": "/app/web",
  "allowed_origins": ["http://localhost", "https://localhost"],
  "backends": [
    {
      "id": "codex",
      "type": "codex",
      "bin": "codex",
      "managed": true,
      "listen": "ws://127.0.0.1:4222",
      "token_file": "/data/codex/app-server-token"
    },
    {
      "id": "opencode",
      "type": "opencode",
      "bin": "opencode",
      "managed": true,
      "listen": "http://127.0.0.1:4096",
      "username": "opencode",
      "password_file": "/data/opencode/server-password"
    }
  ],
  "security": {
    "ticket_ttl_seconds": 60,
    "max_connections": 2,
    "network_access": false,
    "danger_full_access": false
  },
  "ui": {
    "show_tool_messages": false
  },
  "projects": [
    {
      "id": "my-project",
      "name": "My Project",
      "path": "/workspaces/my-project",
      "backend": ["codex", "opencode"]
    }
  ]
}
```

`path` 必须是容器内的 `/workspaces/...` 路径，而不是宿主机路径。`backend` 是数组，同一个工作目录可以绑定多个 backend；页面会为工作区单独提供后端智能体选择。旧的单字符串写法仍然兼容。不需要的 backend 应从配置中删除。

页面只能选择服务端配置过的工作区/backend 组合，不接受客户端直接提交任意 `cwd`。新增其他智能体时需要先实现服务端 backend adapter，并在配置校验和策略边界中显式启用。

Codex 与 OpenCode 的地址、API Key 和模型配置完全分离：

```dotenv
# Codex backend
CODEX_BASE_URL=https://codex-provider.example.com/v1
CODEX_API_KEY=sk-codex-...
CODEX_MODELS=model-a,model-b
CODEX_DEFAULT_MODEL=model-a

# OpenCode backend
OPENCODE_BASE_URL=https://opencode-provider.example.com/v1
OPENCODE_API_KEY=sk-opencode-...
OPENCODE_PROVIDER_ID=custom
OPENCODE_PROVIDER_NAME=My OpenCode Provider
OPENCODE_MODELS=model-c,model-d
OPENCODE_DEFAULT_MODEL=model-c
# 自定义 Provider 可写简称，其他 Provider 写完整 ID
OPENCODE_OCR_MODELS=model-d,opencode/big-pickle
OCR_LANGUAGES=eng+chi_sim
OCR_TIMEOUT_SECONDS=30
```

两个 `*_MODELS` 都使用逗号分隔，默认模型必须包含在对应列表中，模型 ID 必须与上游接口请求中的 `model` 参数完全一致。Gateway 只允许客户端选择服务端配置的 Codex 模型；OpenCode 则只暴露其已连接 provider 返回的模型。

Codex 配置通过 CLI 的独立 `model_provider` 注入，Key 由 `CODEX_API_KEY` 环境变量读取，不执行共享 Provider 登录。当前锁定的 Codex CLI `0.144.5` 只支持 Responses wire API，因此 `CODEX_BASE_URL` 必须提供兼容 OpenAI Responses API 的端点。如果只设置 `CODEX_API_KEY` 而不设置自定义地址，入口脚本仍会使用它完成 Codex 内置 OpenAI 登录，以兼容已有部署。

OpenCode 配置使用 `@ai-sdk/openai-compatible`。部署入口接收 `OPENCODE_API_KEY`，但会在容器内将它重命名为项目专用的 `CCR_OPENCODE_API_KEY`，生成的 JSON 只引用该专用变量且不包含真实 Key。这样 OpenCode Zen 内置免费模型不会误识别自定义 Provider 的 Key。默认情况下模型声明支持文本、图片和视频，以便 OpenCode 转发 `file` part；对于不能原生接收这些媒体的模型，把它加入 `OPENCODE_OCR_MODELS`，图片和视频使用同一份模型判断。当前自定义 Provider 的模型可以填写未限定 ID，例如 `model-d`，它必须属于 `OPENCODE_MODELS`，Gateway 会按 `OPENCODE_PROVIDER_ID/model-d` 路由；OpenCode 内置或其他已连接 Provider 的模型填写完整 ID，例如 `opencode/big-pickle`，这类完整 ID 不要求配置 `OPENCODE_BASE_URL`。自定义 Provider 中模型 ID 本身含 `/` 时也应填写完整 ID，例如 `custom/org/model-name`。需要 OCR 的自定义模型会被声明为纯文本输入，Gateway 在调用 OpenCode 前使用容器内的 Tesseract 离线提取图片文字；视频先由 FFprobe 获取时长，再按 `max(1 秒, 视频时长 / 300)` 的固定密度生成最多 300 个低清候选帧，FFmpeg 选出代表时间点后重新抽取高清帧并复用同一 OCR 流程。OCR 的开始、结果预览和失败状态会显示为前端流程节点；单个附件默认最多处理 30 秒，可用 `OCR_TIMEOUT_SECONDS` 设置为 1–300 秒，该时限覆盖视频探测、候选选择、高清抽帧和文字识别。超时会强制终止对应子进程并结束当前请求，不会停止 Gateway 服务；抽帧或识别失败时请求故障关闭，不会继续发送原始媒体。默认语言为中英文 `eng+chi_sim`，可用 `OCR_LANGUAGES` 调整。`OPENCODE_BASE_URL` 仍必须兼容 OpenAI API，Anthropic、Bedrock、Vertex 等原生协议需要另行配置对应 OpenCode provider。

Tesseract 及其 JavaScript 封装 Tesseract.js 均采用 Apache-2.0 许可，可免费商用。Tesseract 适合本项目当前的离线、低依赖回退；中文界面、复杂排版或表格识别要求更高时，可考虑同为开源方案的 PaddleOCR、RapidOCR 或 EasyOCR，但它们通常需要额外的 Python/ONNX/PyTorch 运行时，镜像体积和内存占用会明显增加。云 OCR SDK 往往只是 SDK 免费，实际 API 通常按量计费且会把截图发送到第三方。

配置完成后执行：

```bash
docker compose up -d --build
```

重新连接 backend 后，页面顶部的模型下拉框会分别显示该 backend 配置的模型。OpenCode 模型使用 `provider/model` 格式，例如 `custom/model-c`；Codex 模型保持上游模型 ID，例如 `model-a`。

镜像会把 `deploy/AGENTS.global.md` 同时作为 Codex 和 OpenCode 的全局指令。该文件默认要求使用简体中文；凡是涉及所选项目的业务、架构、算法、数据流、配置、运行行为或实现的问题，都必须先检索当前工作区、基于仓库证据回答并引用相关文件与符号。仓库证据不足时必须明确说明，不能直接用通用知识补齐。所有 `projects` 中的工作区都会自动继承，不需要逐个复制。修改该文件后重新执行 `docker compose up -d --build`，并新建会话即可生效。仓库内的 `AGENTS.md` 仍可追加项目专属规则。

仅在完全信任的开发机上，可以在服务器的 `config.json` 中启用：

```json
"security": {
  "ticket_ttl_seconds": 60,
  "max_connections": 2,
  "network_access": false,
  "danger_full_access": true
}
```

启用后，Codex 使用 `approvalPolicy: "never"` 与 `danger-full-access` 沙盒；OpenCode 的命令、编辑、子任务、外部目录和网络工具权限全部设为 `allow`。该配置会覆盖 `network_access: false` 的网络限制，并允许访问项目目录之外的文件。修改后需要重启 Gateway。

`ui.show_tool_messages` 控制客户端首次连接时是否默认显示命令输出和文件修改记录。侧栏开关会把用户选择保存在当前设备，并优先于服务器默认值。

### 会话存储

聊天会话不保存在浏览器的 `localStorage`。前端只在 `localStorage` 保存服务器地址、工作区/backend 选择、模型选择和工具详情开关；访问码在勾选“记住访问码”时进入 `localStorage`，否则只放在当前页面会话的 `sessionStorage`。

会话正文由所选 Agent backend 自己持久化：Codex 使用 `CODEX_HOME=/data/codex`，OpenCode 使用映射到 `/data/opencode` 的 XDG 数据/状态目录。`docker-compose.yml` 分别通过 `codex-data` 和 `opencode-data` 命名卷保存这些目录，因此 Gateway 或容器重启后仍能通过 `thread/list` 恢复历史；删除 Docker volume 会一并丢失对应 backend 的会话数据。

### 3. 启动

```bash
docker compose up -d --build
docker compose logs -f gateway
```

Caddy 会为 `.env` 中的域名申请 HTTPS 证书。确认 DNS 已解析到云主机，并开放 80/443 端口。

健康检查：

```bash
curl https://codex.example.com/healthz
```

## 获取并安装 APK

不需要 Xcode，也不要求你的电脑安装 Android Studio。

1. 将仓库推送到 GitHub。
2. 打开 Actions → `Build Android APK` → `Run workflow`。
3. 下载 `cloud-agent-remote-apk` artifact。
4. 解压后把 `cloud-agent-remote.apk` 发送到安卓手机。
5. 在系统设置允许当前文件管理器“安装未知应用”，然后安装 APK。

该工作流当前生成 Debug 签名 APK，适合自己安装测试。公开分发应配置独立 release keystore、版本号和应用签名保护。

本地已经安装 Android SDK 时，也可以运行：

```bash
cd web
npm ci
npm run build
npx cap add android
npm run android:debug
```

APK 位于：

```text
web/android/app/build/outputs/apk/debug/app-debug.apk
```

## 开发与测试

```bash
make test
make build
```

本地启动前端：

```bash
cd web
npm run dev
```

本地启动网关需要先安装配置中启用的 CLI（Codex、OpenCode 或两者），然后复制配置并将项目路径改为本机绝对路径：

```bash
cp config.example.json config.json
cd server
npm install
npm run build
node dist/main.js -config ../config.json
```

当前实现按 `codex-cli 0.144.5` 与 `OpenCode 1.17.18` 验证。升级 Codex CLI 后运行协议检查；升级 OpenCode 后应对其 HTTP/SSE 适配器执行完整回归：

```bash
make protocol
make test
```

## 安全边界

- Gateway 只接受配置中的项目。
- 每个项目必须绑定一个已配置 backend；多个 backend 并存时不能隐式选择。
- `thread/list` 响应会再次按工作目录过滤。
- 客户端只能操作当前连接中已经登记的 thread ID。
- 附件上传必须携带 HTTPS Bearer Token；网关按文件内容识别类型，使用随机文件名写入所选项目的 `.cloud-agent-remote/attachments/`，该应用目录会自行忽略 Git 跟踪，并只允许其中的受支持图片进入 `localImage`、受支持视频进入仅对 OpenCode 启用的 `localVideo`。
- 配置为 OCR 回退的 OpenCode 模型不会接收原始图片或视频；Gateway 仅对已经通过附件目录、文件大小和内容类型校验的媒体调用固定参数的本地 FFprobe、FFmpeg 和 Tesseract 进程，限制执行时间和输出大小，失败时拒绝继续请求。
- `thread/start`、`thread/resume` 和 `turn/start` 的 cwd 与审批参数由服务器配置覆盖；OpenCode 每次发送任务前还会重新写入服务端权限规则。
- 任意 Shell RPC、未知 Agent 方法和未知审批类型默认拒绝。
- Codex app-server 使用独立 capability token；OpenCode server 使用独立 Basic Auth 密码，安卓端都拿不到。
- 手机连接使用一次性 WebSocket ticket，避免把长期 Token 放进 URL 和代理日志。
- 默认模式下 Codex 使用禁网的 workspace sandbox。OpenCode 在禁网配置下会拒绝内置 `webfetch`，但用户明确批准的 shell 命令仍受容器自身网络策略约束。`danger_full_access` 会关闭这些限制。
- `ui.show_tool_messages` 默认隐藏命令输出和文件修改等工具详情；可在侧栏覆盖，用户选择会保存在当前设备。
- 单用户不等于无风险。云端仓库可能包含密钥，建议使用专用账号、最小 Git 凭证、加密数据盘和定期备份。

## 下一阶段

建议按以下顺序扩展：

1. Android Keystore 安全保存访问码和二维码配对。
2. Git status/diff/stage/commit/push 原生页面。
3. 附件安全预览、自动清理与视频抽帧体验。
4. FCM 推送通知与任务完成提醒。
5. 每项目独立容器、CPU/内存/磁盘限制。
6. 多用户身份、审计日志和租户隔离。

如果进入多用户模式，不应复用当前单进程、单 Agent 身份架构；每个用户或工作区需要独立容器、凭证和存储边界。
