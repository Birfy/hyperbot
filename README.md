# Hyperbot

Hyperbot 是基于 openJiuwen Agent Core 的 Bot 应用基座。TypeScript 服务管理 Bot、会话与任务状态，Python Worker 负责执行。应用通过版本化 HTTP、SSE 或 TypeScript SDK 接入，可独立提供聊天界面、任务工作台或自动化入口。

## 当前实现

- 可独立启动的本地 API 和真实 Agent Core Worker。任务执行使用 Agent Core 0.1.21 的 `ReActAgent`。持久执行与人工确认适配是后续工作。
- Bot 创建、私聊、独立任务、SQLite 异步队列和结果。任务提交需要幂等键。服务重启后重新领取待运行任务，已开始的任务标记为中断。
- 每个 Bot 独立的手动记忆与关键词检索。私聊按当前会话注入近期完成轮次。Agent 执行、历史压缩、记忆存储和召回是可替换的 TypeScript 接口。
- 每次运行提供可续接的状态 SSE，SDK 示例用相同接口提交任务和读取结果。

首个切片只监听回环地址，采用单实例队列和单用户 API 凭据。SDK 通过应用服务端接入，应用身份隔离和细粒度授权将在多用户接入阶段实现。执行当前为文本回复，SSE 推送持久化的运行状态。

## 本地运行

需要 Node.js 24、pnpm 11.25.0、Python 3.12 及 OpenAI 兼容模型端点。远程模型端点使用 HTTPS。

```sh
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r workers/agent/requirements.txt
cp .env.example .env
```

在 `.env` 中填模型名称、API 基础地址和模型密钥。运行两次 `openssl rand -hex 32` 生成不同的 API 和 Worker 凭据。启动进程与运行示例前，在各终端加载同一份配置。

```sh
set -a
. ./.env
set +a
```

在不同终端分别启动 Worker 和 API。

```sh
.venv/bin/python workers/agent/worker.py
```

```sh
pnpm start
```

SDK 示例本身可以作为独立的无界面客户端。

```sh
pnpm example "给我列出三项产品发布前的检查"
```

API 默认监听 `127.0.0.1:8701`，Worker 使用 `127.0.0.1:8702`。数据默认保存在 `data/hyperbot.sqlite`。`HYPERBOT_DB` 可指定数据库路径。修改 Worker 端口时同时设置 `HYPERBOT_WORKER_PORT` 和服务端的 `HYPERBOT_WORKER_URL`。

## 代码入口

| 路径 | 内容 |
| --- | --- |
| `packages/contracts` | 公开 DTO、运行状态和跨进程约定 |
| `packages/core` | 执行、历史压缩和记忆端口及默认策略 |
| `packages/sdk` | API 客户端及 SSE 游标 |
| `apps/server` | API、SQLite、任务队列和 Worker 适配 |
| `workers/agent` | Python 请求校验和 Jiuwen 执行器 |
| `examples/task-app.mjs` | 只通过 SDK 调用的任务示例 |

## 验证与开发顺序

```sh
pnpm build
pnpm test
```

测试启动真实服务和 Python Worker，用本地模型端点验证执行、重投、对话上下文、跨 Bot 记忆隔离、SSE 回放和数据库重启恢复。可用 `HYPERBOT_TEST_PYTHON` 选择测试解释器。GitHub Actions 配置在每个 PR 和提交到 `main` 时运行同样的检查。

后续先加入应用与用户权限、群成员和 Bot 接力，再接入模块化工具、Composio、定时和 Webhook。独立电脑、预览和人工接管使用基座契约接入。聊天参考插件和任务工作台分别增加体验测试。
