# WorkBuddy Monitor（本地只读实时观测看板）

面向本机 Antigravity + `workbuddy-subagent-bridge` MCP 场景的**纯本地、零依赖、严格只读**实时观测 Web 看板。

## 安全与只读边界
- **仅监听本机回环**：HTTP 服务固定绑定 `127.0.0.1`（默认端口 `18765`，被占用自动顺延 `+1`），不暴露局域网或公网。
- **严格只读数据源**：仅以只读方式读取以下文件，**绝不打开/写入 `workbuddy.db`**，不修改 `tasks.json` 或任何 `.jsonl` 会话文件，不读取或输出 `auth.json` 凭据：
  - `%LOCALAPPDATA%\workbuddy-subagent-bridge\tasks.json`
  - `%USERPROFILE%\.codebuddy\projects\*\*.jsonl`（主要 MCP / CLI 会话）
  - `%USERPROFILE%\.workbuddy\projects\*\*.jsonl`（可选只读标签页，带来源标识）
  - `%USERPROFILE%\.workbuddy\cache\acc-product-config-v3*.json`（仅提取模型名称与积分参考倍率）
- **敏感信息脱敏**：界面渲染前会对命令与输出中的常见 Bearer / JWT / Token 参数自动脱敏。

## 快速启动
- **方式一（一键双击）**：双击目录下的 `启动观测面板.bat`，将自动启动本地服务并在默认浏览器打开看板地址。
- **方式二（命令行）**：
  ```powershell
  cd T:\work\workbuddy-monitor
  node server.mjs --open
  ```
  或后台静默启动（不自动弹窗）：
  ```powershell
  node server.mjs
  ```

## API 接口（全部只读 `GET`）
- `GET /api/tasks`：按更新时间倒序返回 MCP 任务列表及状态、耗时、工具调用数、Token 汇总与待审批权限摘要。
- `GET /api/tasks/:taskId`：返回单个任务的完整元信息、对话与工具配对时间线、思考块、修改文件清单、Token 与缓存命中率、模型参考倍率。
- `GET /api/stream`：SSE 实时流（`fs.watch` + 1.5 秒轻量轮询兜底），有新事件或状态变更时自动推送至页面。
- `GET /api/sessions` / `GET /api/sessions/:source/:sessionId`：只读浏览本机近期 CLI / 桌面端 `.jsonl` 会话（带来源徽章）。

## 运行测试
```powershell
cd T:\work\workbuddy-monitor
npm test
```
