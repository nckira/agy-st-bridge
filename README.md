# AGY ST-Bridge

> **Zero-dependency Antigravity plugin connecting native [SillyTavern](https://github.com/SillyTavern/SillyTavern) (local PC or phone over LAN / Tailscale) to Antigravity.**  
> **零依赖 Antigravity 插件：通过本地或私有内网 OpenAI 兼容桥接，让原生 SillyTavern（本机或手机酒馆）直接接入 Antigravity。**

---

## ✨ 特性 / Features

- **纯本地零依赖 / Pure Local & Zero Dependencies**：基于原生 Node.js（≥ 18 / 22）内置模块实现，无需 `npm install`，默认仅监听 `127.0.0.1`，不转发任何外部凭证。
- **支持手机酒馆（局域网 / Tailscale）& 自动鉴权 / LAN & Tailscale Mode with Auto Auth (`v1.1.0`)**：
  - 支持将 `bridgeHost` 切换至 `0.0.0.0` 或指定局域网 / Tailscale IP，启动时自动探测并列出本机所有可用接入地址（Wi-Fi 局域网 `192.168.x.x` / Tailscale `100.x.y.z`）。
  - 一旦监听非 `127.0.0.1` 地址，**自动强制开启 Bearer API Key 鉴权**（若未配置则自动生成随机 `stbr_...` 密钥），防止同网段误触。
- **自动兼容工具调用输出封装 & 楼层内报错展示 / Auto `tool_calls` Output Wrapper & In-Bubble Error Display (`v1.2.1`)**：
  - 自动识别酒馆预设/扩展中的单字符串输出封装工具（如 `submit_story_output({ response })`、`izumi_content({ content })` 等），将纯正文自动打包为标准 OpenAI `tool_calls`（流式 & 非流式）返回，同时自动展开历史楼层中的 `tool_calls` 上下文。
  - 子代理报错或拒答时直接将醒目的报错说明写进当前聊天楼层气泡（自动兼容 `<content>` 正则与 `tool_calls` 封装），既不静默变空回，也不会像右上角弹窗那样一闪而过。
- **自定义端口 & 热切换 / Custom Ports & Hot-Swap**：支持自定义桥接端口（默认 `18765`）与 SillyTavern 端口（默认 `8000`），运行中修改端口/地址/密钥自动热重启。
- **防膨胀纯净子 Agent / Stateless RP Writer (`st-writer`)**：内置零多余人设的写作子 Agent，每轮干净读取酒馆完整 Prompt 并回写，不污染主对话上下文。
- **三模式路由 / 3 Model Modes**：
  - `agy-clean`：干净子 Agent 满血写作（日常 RP 推荐）
  - `agy-fast`：轻量快速子 Agent（`flash` 模型，适合快节奏对话）
  - `agy-debug`：主对话亲自读取 Prompt 并附带未渲染宏 `{{...}}` / EJS `<% ... %>` 体检告警（制卡与排错推荐）
- **SSE 心跳保活 & 秒级取消 / SSE Keep-Alive & Abort Handling**：等待生成期间每 10 秒发送标准空内容 SSE delta 包（`delta: { content: "" }`），穿透 SillyTavern 后端与 Cloudflare Tunnel 等反代防 100 秒超时；酒馆点击停止或重 Roll 时自动标记中止，防队列竞态。
- **一键无弹窗启停酒馆 / Headless SillyTavern Launcher**：通过 `/st` 与 `/st off` 一键拉起/关闭本地酒馆与桥接服务。

---

## 🧠 工作原理 / How It Works

```text
[Native SillyTavern (PC 127.0.0.1 or Phone over LAN / Tailscale)]
        │  POST /v1/chat/completions (+ Bearer API Key in LAN mode)
        ▼
[ST-Bridge MCP Server (:18765/v1)]
  ├─ Probe ("Hi" / short check) ──▶ Instant "OK" (green connection light)
  └─ Chat Request ──▶ SSE keep-alive + enqueue prompt (.json + .prompt.md)
                                │
                                ▼
[wait-next.mjs (Reactive Wakeup)] ──▶ Wakes Antigravity (zero idle polling cost)
                                │
                                ▼
[Antigravity Dispatcher]
  ├─ agy-clean / agy-fast ──▶ Stateless `st-writer` subagent writes pure reply
  └─ agy-debug            ──▶ Main agent inspects prompt / macros / EJS & replies
                                │
                                ▼
[ST-Bridge] ──▶ Streams reply back via standard OpenAI SSE chunks & archives turn
```

---

## 📦 安装 / Installation

将本仓库克隆到 Antigravity 的全局插件目录：

```bash
git clone https://github.com/nckira/agy-st-bridge.git ~/.gemini/config/plugins/st-bridge
```

Windows PowerShell：

```powershell
git clone https://github.com/nckira/agy-st-bridge.git "$env:USERPROFILE\.gemini\config\plugins\st-bridge"
```

克隆完成后，Antigravity 会自动扫描并加载 `st-bridge` 插件（包含 MCP Server、`st-writer` 子 Agent 和 `/st` Skill），无需重启或安装任何 npm 包。

---

## 🚀 快速上手 / Quick Start

### 1. 本机 SillyTavern 模式（默认 `127.0.0.1`）
1. 在 Antigravity 对话中输入 `/st`（或 `/st 19000` 指定自定义桥接端口）。
2. 打开本地 SillyTavern（默认 `http://127.0.0.1:8000/`），进入 **API Connections**：
   - **API**：`Chat Completion`
   - **Chat Completion Source**：`Custom (OpenAI-compatible)`
   - **Custom Endpoint (Server URL)**：`http://127.0.0.1:18765/v1`
   - **Custom API Key**：任意非空字符（如 `local`）
   - 点击 **Connect**，在模型列表中选择 `agy-clean`、`agy-fast` 或 `agy-debug`。
3. 结束时输入 `/st off` 一键关闭所有服务。

### 2. 手机酒馆 / 局域网 / Tailscale 模式（存档留在手机上！）
如果你的 SillyTavern 部署在手机（例如 Termux）上，不想搬迁存档：
1. 在 Antigravity 中输入 `/st lan`（或 `/st lan 19000`）。
2. 插件会自动绑定 `0.0.0.0`、**自动生成随机 Bearer API Key（`stbr_...`）**，并打印出你电脑当前的局域网地址（如 `http://192.168.x.x:18765/v1`）和 Tailscale 私网地址（如 `http://100.x.y.z:18765/v1`）。
3. 在手机酒馆的 **Custom (OpenAI-compatible)** 里填入对应地址和随机生成的 **API Key**，点 **Connect** 即可直连！（注意在 Windows 防火墙放行对应端口的专用网络入站连接。）

### 自定义配置 / Custom Settings

随时可以在对话中修改配置（底层调用 `bridge_config` 并持久化保存）：
- “把 ST-Bridge 桥接端口改到 `19000`”
- “切到局域网模式并轮换一次 API Key”
- “切回仅本机 `127.0.0.1` 监听”
- “把本地酒馆路径设为 `D:\SillyTavern`，酒馆端口设为 `8080`”

---

## ⚠️ 风险提示 / Disclaimer

- 本项目仅面向本机或个人私有内网（局域网 / Tailscale）联调使用，**请勿将桥接端口无保护暴露至公网或对接不受信任的公共云酒馆**。
- 无法保证高频自动化长文本场景不触发上游平台风控，请自行评估风险并合理使用；因个人使用产生的账号风险由使用者自行承担。

---

## 🙏 致谢 / Credits

- 灵感源自社区关于“本地酒馆 + OpenAI 兼容文件队列桥接 + Agent 自动唤醒”的实测构想。

## 📄 License

[MIT](./LICENSE)
