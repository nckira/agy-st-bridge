# AGY ST-Bridge

> **Zero-dependency Antigravity plugin connecting native local [SillyTavern](https://github.com/SillyTavern/SillyTavern) to Antigravity over `127.0.0.1`.**  
> **零依赖 Antigravity 插件：通过纯本地 `127.0.0.1` OpenAI 兼容桥接，让原生 SillyTavern 直接接入 Antigravity。**

---

## ✨ 特性 / Features

- **纯本地零依赖 / Pure Local & Zero Dependencies**：基于原生 Node.js（≥ 18 / 22）内置模块实现，无需 `npm install`，仅监听 `127.0.0.1`，不转发任何外部凭证。
- **自定义端口 & 热切换 / Custom Ports & Hot-Swap**：支持自定义桥接端口（默认 `18765`）与 SillyTavern 端口（默认 `8000`），运行中改端口自动热重启。
- **防膨胀纯净子 Agent / Stateless RP Writer (`st-writer`)**：内置零多余人设的写作子 Agent，每轮干净读取酒馆完整 Prompt 并回写，不污染主对话上下文。
- **三模式路由 / 3 Model Modes**：
  - `agy-clean`：干净子 Agent 满血写作（日常 RP 推荐）
  - `agy-fast`：轻量快速子 Agent（`flash` 模型，适合快节奏对话）
  - `agy-debug`：主对话亲自读取 Prompt 并附带未渲染宏 `{{...}}` / EJS `<% ... %>` 体检告警（制卡与排错推荐）
- **SSE 心跳保活 & 秒级取消 / SSE Keep-Alive & Abort Handling**：等待生成期间定时发送 `: keep-alive` 注释防超时；酒馆点击停止或重 Roll 时自动标记中止，防队列竞态。
- **一键无弹窗启停酒馆 / Headless SillyTavern Launcher**：通过 `/st` 与 `/st off` 一键拉起/关闭本地酒馆与桥接服务。

---

## 🧠 工作原理 / How It Works

```text
[Native SillyTavern (127.0.0.1:8000)]
        │  POST /v1/chat/completions
        ▼
[ST-Bridge MCP Server (127.0.0.1:18765/v1)]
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

将本仓库克隆到 Antigravity 的全局插件目录（Windows 示例）：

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

1. 在 Antigravity 对话中输入：
   - `/st` —— 使用默认端口启动桥接（`18765`）与本地酒馆
   - `/st 19000` —— 使用自定义桥接端口 `19000` 启动
   - 首次使用时若未配置本地 SillyTavern 路径，直接告诉 Agent 你的酒馆目录（例如 `D:\SillyTavern`），插件会持久化保存。
2. 打开本地 SillyTavern（默认 `http://127.0.0.1:8000/`），进入 **API Connections**：
   - **API**：`Chat Completion`
   - **Chat Completion Source**：`Custom (OpenAI-compatible)`
   - **Custom Endpoint (Server URL)**：`http://127.0.0.1:18765/v1`（如修改了端口则填对应端口）
   - **Custom API Key**：任意非空字符（如 `local`）
   - 点击 **Connect**，在模型列表中选择 `agy-clean`、`agy-fast` 或 `agy-debug`。
3. 像平常一样在酒馆里发消息即可；结束时在 Antigravity 中输入 `/st off` 一键关闭所有服务。

### 自定义端口与配置 / Custom Ports

你可以随时在对话中直接要求修改配置（底层调用 `bridge_config` 并持久化到插件数据目录）：

- “把 ST-Bridge 桥接端口改到 `19000`”
- “把本地酒馆路径设为 `D:\SillyTavern`，酒馆端口设为 `8080`”

---

## ⚠️ 风险提示 / Disclaimer

- 本项目仅提供纯本地 `127.0.0.1` 的开发测试与角色卡联调桥接方案，**不建议将其暴露至公网或对接不受信任的公共云酒馆**。
- 无法保证高频自动化长文本场景不触发上游平台风控，请自行评估风险并合理使用；因个人使用产生的账号风险由使用者自行承担。

---

## 🙏 致谢 / Credits

- 灵感源自社区关于“本地酒馆 + OpenAI 兼容文件队列桥接 + Agent 自动唤醒”的实测构想。

## 📄 License

[MIT](./LICENSE)
