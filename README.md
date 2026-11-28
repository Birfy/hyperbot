# Hyperbot

Hyperbot 是基于 openJiuwen Agent Core 的 Bot 应用基座。TypeScript 服务管理 Bot、会话与任务状态，Python Worker 负责执行。应用通过版本化 HTTP、SSE 或 TypeScript SDK 接入，可独立提供聊天界面、任务工作台或自动化入口。

## 当前实现

- 可独立启动的本地 API 和真实 Agent Core Worker。任务执行使用 Agent Core 0.1.21 的 `ReActAgent`。持久执行与人工确认适配是后续工作。
- Bot 创建、私聊、独立任务、SQLite 异步队列和结果。任务提交需要幂等键。服务重启后重新领取待运行任务，已开始的任务标记为中断。
- 每个 Bot 独立的手动记忆与关键词检索。私聊按当前会话注入近期完成轮次。Agent 执行、历史压缩、记忆存储和召回是可替换的 TypeScript 接口。
- 每次运行提供可续接的状态 SSE，SDK 示例用相同接口提交任务和读取结果。
- 群成员包含真人和 Bot。群消息可以显式点名多个 Bot。指定一个接手 Bot 时，首个 Bot 先执行，接手 Bot 继承阶段结果并向原群交付一次最终回复。群级 SSE 可回放来自不同客户端的消息和任务状态。
- 应用登记与可撤销的服务端凭据。每条凭据绑定一个应用和一个本地用户，按应用范围、资源归属与群成员身份授权。

基座监听回环地址，当前使用单实例运行队列。`HYPERBOT_API_TOKEN` 是实例管理者凭据。应用服务端使用登记的受限凭据。执行当前为文本回复，SSE 推送持久化的运行状态和已提交的群消息。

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

## 接入群聊应用

用管理者 SDK 客户端注册用户与应用，并为用户签发凭据。应用能力范围可包含 `bots` 和 `groups`。前者允许使用该用户自己的 Bot、私聊和记忆，后者允许进入该用户所在的群。凭据返回一次，由应用服务端保管。

```ts
const user = await admin.createUser("Alice");
const app = await admin.createApplication("Chat", ["bots", "groups"]);
const credential = await admin.issueAppCredential(app.id, user.id);
const client = new HyperbotClient(baseUrl, credential);

const group = await client.createGroup("晨报");
const researcher = await client.createBot("研究", "整理输入中的事实与来源。");
const writer = await client.createBot("编辑", "依据交接材料写简报。");
await client.addGroupMember(group.id, "bot", researcher.id);
await client.addGroupMember(group.id, "bot", writer.id);
const dispatch = await client.postGroupMessage(group.id, {
  input: "整理今天的输入并生成简报",
  mentionedBotIds: [researcher.id],
  handoffBotId: writer.id,
}, crypto.randomUUID());
const result = await client.waitForRun(dispatch.runs[0].id);
```

群主可加入其他本地用户和自己拥有的 Bot。`listGroupMessages` 用消息 ID 翻页至当前群尾，`groupEvents` 用事件 ID 恢复订阅。群运行使用本群可见消息，交接发给接手者的是当前任务和阶段结果。私聊历史和 Bot 私有记忆只用于相应的私有执行。

群聊路由和特定 Bot 身份参考 [JiuwenSwarm 的 SwarmChat 桥接实现](https://github.com/openJiuwen-ai/jiuwenswarm/blob/7204757428f34c65330ba1465a673126bc6e4f5e/jiuwenswarm/server/jiuwenmate/swarmchat/bridge.py)。群聊呈现和可追踪委派参考 [OpenMausBot 的群组与协作说明](https://docs.openmausbot.com/docs/features/chat-and-teams)。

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

测试启动真实服务和 Python Worker，用本地模型端点验证执行、重投、群成员身份、双 Bot 接力、私有上下文隔离和 SSE 回放。迁移与恢复测试覆盖旧数据、启动中的接力及应用权限撤销。可用 `HYPERBOT_TEST_PYTHON` 选择测试解释器。GitHub Actions 配置在每个 PR 和提交到 `main` 时运行同样的检查。

后续接入模块化工具、Composio、定时和 Webhook。独立电脑、预览和人工接管使用基座契约接入。聊天参考插件和任务工作台分别增加体验测试。
