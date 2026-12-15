# AI 三方圆桌讨论室 (AI Roundtable)

**打通本机 Google Antigravity、ChatGPT / Codex 桌面客户端与官方 Gemini 网页端（`gemini.google.com`）的三方实时群聊协同与跨端记忆互通插件。**

> **English Summary**: **AI Roundtable** bridges your local **Google Antigravity**, **ChatGPT / Codex Desktop**, and **Official Gemini Web (`gemini.google.com`)** on `127.0.0.1` with zero third-party cloud relays. Conduct real-time three-way roundtable discussions (**You + Antigravity + ChatGPT**) across multiple local repositories with automatic mutual-consensus convergence, or seamlessly search and continue any project/conversation/memory across clients.

---

## 核心特性

### 1. 双形态三方实时协同（同屏群聊 + 原生窗口内嵌互调）
- **形态 B · AI 三方圆桌讨论室（Antigravity 侧边栏面板 & 独立浏览器全屏 Web UI）**：
  - 你、Antigravity 与 ChatGPT 在同一聊天室内实时研讨，遵循**严格一替一棒轮换发言**，零八股预设提示词。
  - **无固定轮次上限，双向共识自动收敛**：取消机械的固定轮数截断；当一方认为方案完备提议收敛时，自动交由另一方复核，仅在双方均确认**「无异议」**（或需要你拍板决策）时才自动停止。
- **形态 A · 双客户端原生对话框直连**：
  - 在 **Antigravity** 对话框中直接调用 `chatgpt_discuss` 与本机 ChatGPT 多轮探讨，自动原文展示 ChatGPT 回复；
  - 在 **ChatGPT / Codex 桌面端**直接调用 `antigravity_discuss` 与本机运行中的 Antigravity 多轮探讨，自动携带会话 ID 保持连续记忆。

### 2. 细粒度模型与思考等级自由切换
- **Antigravity 侧**：支持切换具体模型（`Gemini 4 Carbon`、`Gemini 4 Argon`、`Gemini 3.8 Flash`、`Opus 5.5`）及思考等级（`Low` / `Medium` / `High`），并根据所选模型动态渲染真实发言徽标。
- **ChatGPT 侧**：支持指定具体模型（或跟随本机 `.codex/config.toml` 默认模型）及推理强度（`Low` / `Medium` / `High` / `XHigh` / `Max` / `Ultra`）。

### 3. 主题项目空间、多代码仓联合挂载 & 双端独立「三方圆桌」项目归档
- **二级项目化管理（`📁 主题项目空间 → 💬 讨论群`）**：支持按课题或业务线创建「主题项目空间」，空间下新建的讨论群自动继承空间默认关联的本地工作区；删除空间时群聊安全解绑至「未分组讨论」，不丢聊天记录。
- **独立「三方圆桌」项目归档（零污染工程项目会话列表）**：自动在 Antigravity 与 ChatGPT / Codex 桌面端注册专属的 **「三方圆桌」** 项目，所有圆桌产生的底层会话统一收纳至该项目下，不再混入你原有的各个业务/工程项目聊天列表中。
- **多项目联合只读挂载**：单个讨论群可**同时勾选任意多个本地项目或补充自定义目录**——ChatGPT 侧自动将所有目标项目以 `--add-dir` 只读挂载，Antigravity 侧自动注入完整多项目工作区真实路径表，既保持会话列表清爽，又保留跨仓库联合推演与查阅代码的完整视野。

### 4. 首发方一键指定、随时打断不跳轮 & 长耗时防超时恢复
- **指定首发方按钮**：输入栏内置 `⚡ 首发: 自动` ⇄ `🤖 Antigravity 先` ⇄ `🧠 ChatGPT 先` 切换开关，也可在提问中用自然语言临时点名（如 `@chatgpt`、「让 GPT 先说」）。
- **中途打断不串轮**：任意一方深度思考时可随时点击 `⏹ 停止` 或直接发送新消息插嘴引导；系统自动记忆被打断的发言方，下一轮优先由其接续输出完整答复，不会错跳给另一方。
- **600 秒滑动心跳 + 迟到回复一键收回**：针对大型代码库多步检索场景采用 600 秒空闲滑动心跳（最高 1800 秒上限），只要模型仍在推进工具步数即自动续期；即使极端超时也可在气泡上一键点击**「🔄 收回后台回复并继续接力」**无损接回长回复。
- **一键清空上下文**：讨论完一个子问题后可点击顶栏 `🧹 清空上下文`，就地重置双端会话 ID，避免旧议题污染新话题或浪费历史 Token。

### 5. 跨端历史零拷贝续接 + 官方 Gemini 网页端（`gemini.google.com`）同步
- **双端记忆与产物互通**：双方通过只读 MCP 服务直接检索、读取对方的本地项目、历史对话全文、Plan 方案书、全局沉淀记忆（`MEMORY.md`）与 Antigravity 生成的 Artifact 文档。
- **Gemini 网页对话同步扩展**：配套 Chrome / Edge MV3 本地扩展（`gemini-web-extension/`），一键或自动将 `gemini.google.com` 网页多轮对话同步至本地库，既可在双端通过 MCP 检索，也可在圆桌点击 `✨ 导入 Gemini` 一键建群让双模型接着网页前情继续推演。

---

## 系统架构

```mermaid
flowchart TB
    User["👤 用户 (Antigravity 侧边栏 / 浏览器 Web UI / 双端原生聊天框)"]

    subgraph AGY["Google Antigravity 桌面端"]
        AgyAgent["🤖 Antigravity Agent<br/>(Gemini 4 Carbon / Argon / 3.8 Flash / Opus 5.5)"]
        Sidecar["⚡ Roundtable Sidecar 服务<br/>(sidecars/roundtable/main.mjs · 127.0.0.1:18765)"]
        GptMcp["🔌 chatgpt-projects MCP<br/>(scripts/chatgpt_mcp_server.py)"]
    end

    subgraph CODEX["ChatGPT / Codex 桌面端"]
        GptAgent["🧠 ChatGPT / Codex CLI & Desktop"]
        AgyMcp["🔌 antigravity_projects MCP<br/>(scripts/antigravity_mcp_server.py)"]
    end

    subgraph BROWSER["Chrome / Edge 浏览器 (可选)"]
        GemExt["✨ Gemini 网页对话同步扩展<br/>(gemini.google.com -> 本地同步库)"]
    end

    subgraph STORAGE["本地存储 (100% 本机磁盘 · 宿主库严格只读)"]
        AgyDB[("~/.gemini/antigravity<br/>会话库 & Artifacts (只读)")]
        CodexDB[("~/.codex<br/>会话库 & 全局记忆 (只读)")]
        RTStore[("scratch/ai-roundtable<br/>讨论群 / 主题空间 / Gemini 网页历史")]
    end

    User <--> Sidecar
    User <--> AgyAgent
    User <--> GptAgent

    Sidecar <-->|"agentapi 原生编排"| AgyAgent
    Sidecar <-->|"codex exec / resume (read-only)"| GptAgent
    Sidecar <--> RTStore
    Sidecar -->|"只读发现项目"| AgyDB
    Sidecar -->|"只读发现项目"| CodexDB

    AgyAgent <--> GptMcp
    GptMcp -->|"只读检索项目/会话/记忆"| CodexDB
    GptMcp -->|"chatgpt_discuss"| GptAgent
    GptMcp -->|"只读检索"| RTStore

    GptAgent <--> AgyMcp
    AgyMcp -->|"只读检索项目/会话/Artifact"| AgyDB
    AgyMcp -->|"antigravity_discuss (HTTP 回环鉴权)"| Sidecar
    AgyMcp -->|"只读检索"| RTStore

    GemExt -->|"X-Gemini-Sync-Token 回环同步"| Sidecar
```

---

## 环境要求

| 组件 | 版本 / 说明 |
| :--- | :--- |
| **操作系统** | Windows 10/11（主力验证），同时兼容 macOS / Linux 路径 |
| **Node.js** | `>= 22.5.0`（使用 Node 内置 `node:sqlite`，**零 `npm install` 第三方依赖**） |
| **Python** | `>= 3.9`（纯标准库实现 MCP 与桥接服务，**零 `pip install` 第三方依赖**） |
| **Google Antigravity** | 已安装并登录本机 Antigravity 客户端 |
| **ChatGPT / Codex** | 已安装并登录本机 ChatGPT / Codex 桌面客户端（提供本机 `codex` CLI 与 `~/.codex`） |
| **Chrome / Edge（可选）** | 仅在需要同步 `https://gemini.google.com` 官方网页对话时加载本地扩展 |

---

## 快速安装

### 1. 克隆仓库并执行一键安装

```bash
git clone https://github.com/wendi1015/ai-roundtable.git
cd ai-roundtable

# 第一步：环境自检（不修改任何文件）
python install.py --check

# 第二步：一键安装 Antigravity 插件、Codex 双向桥接与浏览器扩展目录
python install.py
```

`install.py` 会自动完成以下配置（无需手写任何绝对路径）：
1. 将插件安装至 `~/.gemini/config/plugins/chatgpt-workspace`，并按你本机的 Python 路径自动生成 `mcp_config.json`（若已有 `mcp_config.json` 则无损合并 `chatgpt-projects` 服务）；
2. 在 `~/.codex/config.toml` 中幂等写入 `[mcp_servers.antigravity_projects]` 托管配置块，并安装 `~/.codex/skills/antigravity-sync/SKILL.md`；
3. 将 Chrome / Edge 扩展文件部署至 `~/.gemini/antigravity/scratch/ai-roundtable/gemini-web-extension`。

> 可选参数：
> - 仅安装 Antigravity 侧插件（跳过 `~/.codex` 配置）：`python install.py --skip-codex`
> - 卸载插件与托管配置块（保留历史圆桌群聊记录）：`python install.py --uninstall`

### 2. 重启客户端生效
1. 重启 **Google Antigravity**，在插件管理器中确认 **ChatGPT Workspace & Roundtable** 已启用；
2. 重启 **ChatGPT / Codex 桌面端**，使其加载 `antigravity_projects` MCP 服务；
3. 在 Antigravity 右侧辅助面板点击 **「三方圆桌」** 图标，或直接在浏览器打开 `http://127.0.0.1:18765` 即可进入全屏三方圆桌讨论室。

### 3. （可选）加载官方 Gemini 网页对话同步扩展
1. 在 Chrome 打开 `chrome://extensions`（Edge 打开 `edge://extensions`），开启**「开发者模式」**；
2. 点击**「加载已解压的扩展程序」**（Load unpacked），选择安装脚本输出的目录：
   `<你的用户主目录>/.gemini/antigravity/scratch/ai-roundtable/gemini-web-extension`
3. 打开或刷新 `https://gemini.google.com`，页面右下角会出现 **「⚡ 同步到圆桌」** 悬浮按钮（圆桌服务启动时会自动向扩展目录写入本机随机同步密钥 `sync_config.js`）。

---

## 使用指南

### 场景一：在「AI 三方圆桌讨论室」同屏研讨
1. **建立主题空间与多项目讨论群**：
   - 点击左侧栏 `📁+` 创建**主题项目空间**（例如绑定前端仓与后端仓）；
   - 点击 `+ 新建` 创建讨论群，可勾选任意数量的本地工作区目录（或填入自定义路径）。
2. **自选模型、思考等级与首发方**：
   - 在顶部工具栏分别选择 Antigravity 模型（`Gemini 4 Carbon` / `Argon` / `3.8 Flash` / `Opus 5.5` + `Low/Medium/High`）与 ChatGPT 模型及推理等级；
   - 点击输入栏下方的 `⚡ 首发: 自动` 按钮可切换为 `🤖 Antigravity 先` 或 `🧠 ChatGPT 先`，也可切换讨论模式（`双模圆桌互评` / `仅问 Antigravity` / `仅问 ChatGPT` / `双模收敛总结`）。
3. **动态交互与上下文管理**：
   - 双方会自动交替接力直至双向确认「无异议」后停止；
   - 讨论中途随时点击 `⏹ 停止` 或直接输入新要求插话，被打断方会自动接续作答；
   - 切换新子话题时点击右上角 `🧹 清空上下文`，即可在不删群的前提下开启全新上下文；
   - 点击左侧 `✨ 导入 Gemini` 可将同步过来的 `gemini.google.com` 网页对话一键导入圆桌继续推演。

### 场景二：在 Antigravity 或 ChatGPT 原生窗口内跨端协作
你也可以直接在任一客户端的原生对话框中用自然语言调用：
- **在 Antigravity 中**：
  - *「列出我在 ChatGPT 客户端里的所有本地项目和最近活跃对话」*
  - *「读取我在 ChatGPT 里昨天关于接口鉴权的那条对话，我们接着往下写」*
  - *「关于当前项目的重构方案，你和 ChatGPT（high 思考等级）交替讨论直到达成无异议共识，并把每一轮双方原文展示给我」*
- **在 ChatGPT / Codex 桌面端中**：
  - *「查一下我在 Antigravity 里最近有哪些会话和生成的方案文档」*
  - *「把这份架构设计发给 Antigravity 的 Opus 5.5 (High) 一起交替评审，收敛后汇总共识与分歧」*
  - *「搜索我刚从 Gemini 网页端同步过来的对话记录」*

---

## 双端 MCP 工具一览

| 所属服务（宿主客户端） | 工具名称 | 功能说明 |
| :--- | :--- | :--- |
| `chatgpt-projects`（供 Antigravity 调用） | `chatgpt_list_projects` | 列出 ChatGPT / Codex 本地项目、目录映射与活跃统计 |
| `chatgpt-projects` | `chatgpt_list_conversations` | 按项目或全局列出 ChatGPT 历史对话列表 |
| `chatgpt-projects` | `chatgpt_get_conversation` | 读取指定 `thread_id` 的完整对话、Plan 方案书与提炼摘要 |
| `chatgpt-projects` | `chatgpt_search_history` | 在所有 ChatGPT 对话、Plan 与记忆中全文搜索关键词 |
| `chatgpt-projects` | `chatgpt_get_memories` | 读取 `~/.codex` 沉淀的全局记忆（`MEMORY.md`）与任务摘要 |
| `chatgpt-projects` | `chatgpt_discuss` | 实时调用本机 ChatGPT 模型多轮对谈（支持选模型、思考等级与 `thread_id` 续聊） |
| `chatgpt-projects` & `antigravity_projects` | `gemini_web_list_conversations` | 列出已同步到本地的 `gemini.google.com` 官方网页对话 |
| `chatgpt-projects` & `antigravity_projects` | `gemini_web_search_history` | 全文搜索已同步的 Gemini 官方网页对话 |
| `chatgpt-projects` & `antigravity_projects` | `gemini_web_get_conversation` | 读取指定 `gemini_id` 的完整网页多轮问答全文 |
| `antigravity_projects`（供 ChatGPT 调用） | `antigravity_list_projects` | 列出 Antigravity 本地工作区项目与活跃状态 |
| `antigravity_projects` | `antigravity_list_conversations` | 按项目或全局列出 Antigravity 历史会话与关联产物 |
| `antigravity_projects` | `antigravity_get_conversation` | 读取指定 `conversation_id` 的完整对话记录与产物清单 |
| `antigravity_projects` | `antigravity_search_history` | 在 Antigravity 会话正文与 Markdown 产物中全文搜索关键词 |
| `antigravity_projects` | `antigravity_get_artifact` | 读取 Antigravity 会话生成的 Markdown 方案书 / 报告全文 |
| `antigravity_projects` | `antigravity_discuss` | 实时调用本机 Antigravity 模型多轮对谈（支持选模型、思考等级与 `conversation_id` 续聊） |

---

## 隐私与安全架构

1. **纯本地回环通信（Zero Cloud Relay）**：Sidecar HTTP 服务仅绑定 `127.0.0.1` 本地回环网卡，所有跨端消息与上下文均在你自己的电脑内存与磁盘闭环流转，不经过任何第三方服务器。
2. **多层随机动态令牌鉴权**：
   - Web 页面请求校验进程级 192-bit 随机 `X-Roundtable-Token` 并启用严格 `Origin` 校验，阻断跨站请求伪造；
   - MCP 回环桥接接口校验独立的 `X-Bridge-Token`；
   - 浏览器扩展同步接口校验独立的本机 `X-Gemini-Sync-Token`。
3. **宿主数据库严格只读 & 防递归死锁**：
   - 对 `~/.codex` 与 `~/.gemini/antigravity` 的内部 SQLite 数据库与 JSONL 日志仅做只读查询（`mode=ro`），绝不写入或删改宿主内部状态；
   - `codex exec` 默认运行于 `--sandbox read-only` 只读沙箱，并通过 `ROUNDTABLE_PEER_CALL=1` 环境变量阻断 `A -> B -> A` 无限工具递归。

---

## 目录结构

```text
ai-roundtable/
├── install.py                      # 跨平台一键安装 / 自检 / 卸载脚本（零第三方依赖）
├── plugin.json                     # Antigravity 插件清单
├── mcp_config.example.json         # MCP 配置模板（install.py 会自动生成本机 mcp_config.json）
├── assets/
│   └── logo.svg                    # 插件图标
├── scripts/
│   ├── chatgpt_mcp_server.py       # 供 Antigravity 调用的 ChatGPT + Gemini Web MCP 服务
│   ├── antigravity_mcp_server.py   # 供 ChatGPT 调用的 Antigravity + Gemini Web MCP 服务
│   ├── roundtable_bridge.py        # 双端实时对谈核心桥接与模型/思考等级解析器
│   └── gemini_web_store.py         # 官方 Gemini 网页同步对话只读存储与检索模块
├── sidecars/
│   └── roundtable/
│       ├── sidecar.json            # Antigravity Sidecar 面板声明
│       ├── package.json            # ESM 模块声明（零外部 npm 依赖）
│       ├── main.mjs                # 三方圆桌后端编排引擎与本地 HTTP 服务
│       └── web/                    # 三方圆桌前端界面（index.html / app.js / styles.css）
├── skills/
│   └── chatgpt-sync/SKILL.md       # Antigravity 侧跨端同步与三方对谈技能说明
├── codex-skills/
│   └── antigravity-sync/SKILL.md   # ChatGPT / Codex 侧跨端同步与三方对谈技能说明
├── gemini-web-extension/           # Chrome / Edge MV3 官方 Gemini 网页对话同步扩展
└── tests/                          # 全离线前后端与桥接层回归测试套件（Node + Python）
```

---

## 运行测试

所有单元测试均为 100% 离线沙箱测试（自动 Mock 模型调用、子进程与网络 I/O，不消耗任何模型额度）：

```bash
# 运行 Node.js 前后端测试套件（48 项测试）
node --test tests/roundtable_backend.test.mjs tests/roundtable_frontend.test.mjs

# 运行 Python 桥接与双端 MCP 协议测试套件（15 项测试）
python -m unittest discover -s tests -p "test_*.py" -v
```

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
