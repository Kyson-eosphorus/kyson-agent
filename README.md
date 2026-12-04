# Kyson Agent

**Kyson Agent** 是一个面向本地工作区与 MCP 生态的双模式 Electron 桌面端 Agent 工作台（`Kyson Studio · Local MCP & Web-Relay Workbench`），将远端模型推理能力与本地文件操作、Diff 审查、MCP 工具和受控终端安全解耦。

## 核心特性

- **双模式共用同一套本地 `AgentRuntime`**
  - **模式 A（网页分栏）**：通过隔离的 `WebContentsView`（`partition: 'persist:kyson-relay'`、`contextIsolation: true`、`sandbox: true`）直接对接网页端中转站，主进程通过 CDP `Network` 域监听流式回复，同时保留手动粘贴/复制兜底。
  - **模式 B（沉浸对话）**：原生聊天界面 + 工具卡片，支持 OpenAI 兼容 API 与内置离线 `MockProvider` 闭环演练。
- **XML + `SEARCH/REPLACE` 局部补丁协议**：规避 JSON 包大段代码转义失败和截断问题，支持批量只读调用打包与单轮生成局部 Diff。
- **安全 Workspace 沙箱与可保护用户编辑的回滚**：
  - `realpathSync` 校验路径边界（拦截越界、符号链接、UNC 网络路径及 `.env`/私钥等敏感文件自动读取）。
  - 写前内存计算红绿 Diff，审批绑定文件 `sha256`，防止并发修改覆盖。
  - `node:sqlite` 记录任务事件、`(runId, callId)` 幂等去重与文件基线快照，回滚时自动跳过任务后被用户手动修改的文件。
- **官方 MCP Client Host（`stdio`）**：集成 `@modelcontextprotocol/sdk`，兼容标准 `mcpServers` JSON 配置，带显式信任门禁与进程清理。
- **隔离终端体系**：Agent 命令走独立受控 `CommandRunner`（带退出码、超时、日志落盘与进程树终止）；用户交互终端基于 `@lydell/node-pty` + `@xterm/xterm`。

## 目录结构

```text
src/
  main/        # 主进程：IPC、AgentRuntime、Providers、McpHost、WorkspaceManager、CommandRunner、PtyManager、SqliteStore
  preload/     # 最小化 contextBridge API
  renderer/    # React + Vite 双模式桌面工作台 UI
  shared/      # 公共类型与 XML/SEARCH-REPLACE 协议解析器
tests/         # Vitest 单元测试与端到端集成测试
build/         # 应用图标资源
```

## 快速开始（Windows）

项目在 `.toolchain/node` 中支持独立便携式 Node.js v22 工具链，并通过 `.npmrc` 配置镜像。

- **启动开发模式**：双击 `start.bat`
- **运行自动化测试**：双击 `test.bat`
- **打包本地原生 `.exe` 客户端**（输出至 `dist/win-unpacked/KysonAgent.exe`）：双击 `build_exe.bat`

### 常用命令

```powershell
npm run typecheck   # TypeScript 类型检查
npm test            # Vitest 单元与集成测试（协议、沙箱回滚、MCP stdio、Runtime 闭环）
npm run build       # 构建 main / preload / renderer 产物
npm run pack:win    # 打包目录版 Windows 可执行客户端
```
