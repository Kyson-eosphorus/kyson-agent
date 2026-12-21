# Kyson Agent

**Kyson Agent** 是一个面向本地工作区与 MCP 生态的双模式 Electron 桌面端 Agent 工作台（`Kyson Studio · Local MCP & Web-Relay Workbench`），将远端模型推理能力与本地文件操作、Diff 审查、MCP 工具、Skills 技能库、统计中心和受控终端安全解耦。

## 核心特性

- **双模式共用同一套本地 `AgentRuntime`**
  - **模式 A（网页分栏）**：通过隔离的 `WebContentsView`（`partition: 'persist:kyson-relay'`、`contextIsolation: true`、`sandbox: true`）直接对接网页端中转站，主进程通过 CDP `Network` 域监听流式回复，同时保留手动粘贴/复制兜底。
  - **模式 B（沉浸对话 Studio）**：原生聊天界面 + 环境光晕欢迎舞台 + 工具卡片，支持 OpenAI 兼容 API 与内置离线 `MockProvider` 闭环演练。
- **Optical Prism 光学界面体系**
  - 内置四象限一键切换配色：**深空黑曜** / **暖炭玄岩** / **白昼冷晶** / **暖白画册**。
  - 原生无边框窗口（`titleBarStyle: 'hidden'` + 动态 `titleBarOverlay`）、多层景深阴影、顶边受光高光、带行号槽 Diff 视图以及随深浅主题实时换肤的交互终端。
  - **会呼吸的浅水上下文小试管（`ContextVial`）**：实时展示单次请求上下文窗口占比（非历史累计），带 75% / 90% 刻度环与语义变色。
- **文件附件与多模态递图管道**
  - 模式 A / B 输入框均支持 **点击「添加附件」** 与 **拖拽放入** 图片（PNG/JPG/WEBP/GIF，带缩略图预览）、PDF/二进制文件、`SKILL.md` 与代码/文本文档。
  - 网页端模式通过主进程 CDP `DOM.setFileInputFiles` 自动把附件上传到网页输入框；OpenAI API 模式自动编码为标准多模态 `image_url` 内容块。
  - 内置 `workspace.read_image` 工具，允许远端模型在任务途中按需查看本地生成的图片（零本地 OCR）。
- **原生 Skills 技能库（`SKILL.md`）**
  - 自动扫描 `<workspace>/.agents/skills/`、上级 `.agents/skills/` 与手动导入目录；右侧 **「Skills」** 面板支持启停、预览、导入与一键「附加到对话」。
  - 首轮仅注入启用 Skill 的精简清单，模型按需通过 `skill.read` 渐进读取完整 `SKILL.md` 与配套模板/脚本（严格限制在 Skill 目录内防越界）。
- **本地活跃度与 Token 统计中心（Analytics）**
  - 基于 `node:sqlite` `STRICT` 数据表，严格区分 `reported` / `estimated` / `unknown` 三种来源，支持 OpenAI Responses/Chat、Claude Messages、Gemini GenerateContent 协议归一化与 `request_id` 幂等质量升级。
  - 提供 30/90/365 天 GitHub 风格活跃度热力图（支持按 Token / 请求数 / 会话数 / 工具数 / 代码变更行数切换）、每日趋势堆叠图、模型分布、会话明细下钻、CSV/JSON 导出，以及纯内存隔离的 **365 天演示样本** 预览。
- **XML + `SEARCH/REPLACE` 局部补丁协议**：规避 JSON 包大段代码转义失败和截断问题，支持批量只读调用打包与单轮生成局部 Diff。
- **安全 Workspace 沙箱与可保护用户编辑的回滚**：
  - `realpathSync` 校验路径边界（拦截越界、符号链接、UNC 网络路径及 `.env`/私钥等敏感文件自动读取）。
  - 写前内存计算红绿 Diff，审批绑定文件 `sha256`，防止并发修改覆盖。
  - 回滚时自动检测并保留任务之后用户手动编辑过的文件。
- **官方 MCP Client Host（`stdio`）**：集成 `@modelcontextprotocol/sdk`，兼容标准 `mcpServers` JSON 配置，带显式信任门禁与进程清理。
- **隔离终端体系**：Agent 命令走独立受控 `CommandRunner`（带退出码、超时、日志落盘与进程树终止）；用户交互终端基于 `@lydell/node-pty` + `@xterm/xterm`。

## 目录结构

```text
src/
  main/
    analytics/   # Usage 归一化、SQLite 仓储、Collector 与 365 天演示数据
    mcp/         # 官方 MCP stdio Client Host
    providers/   # Mock / OpenAI 兼容 API（含多模态） / Web Relay CDP 桥接
    runtime/     # 统一状态机、附件管线、遥测采集与交接检查点
    security/    # 权限矩阵与风险分级
    skills/      # SkillManager 自动发现、安全读取与附件检测
    store/       # node:sqlite 任务/幂等去重/文件快照存储
    terminal/    # 隔离 CommandRunner 与交互式 PTY
    workspace/   # 沙箱文件操作、readImage、Diff 与安全回滚
  preload/       # 最小化 contextBridge API（含 webUtils.getPathForFile）
  renderer/      # React + Vite 双模式 Optical Prism 工作台 UI
  shared/        # 公共类型、Analytics 契约与 XML/SEARCH-REPLACE 协议
tests/           # Vitest 单元测试与端到端集成测试（6 个测试文件 / 25 项测试）
build/           # 应用图标资源
```

## 快速开始（Windows）

项目支持在 `.toolchain/node` 中放置独立便携式 Node.js v22 工具链，并通过 `.npmrc` 配置镜像。

- **启动开发模式**：双击 `start.bat`
- **运行自动化测试**：双击 `test.bat`
- **打包本地原生 `.exe` 客户端**（输出至 `dist/win-unpacked/KysonAgent.exe`）：双击 `build_exe.bat`

### 常用命令

```powershell
npm run typecheck   # TypeScript 类型检查
npm test            # Vitest 单元与集成测试（协议、沙箱回滚、MCP stdio、Runtime、Analytics、Attachments/Skills）
npm run build       # 构建 main / preload / renderer 产物
npm run pack:win    # 打包目录版 Windows 可执行客户端
```

## License

MIT
