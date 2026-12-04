# TypeScript SDK 使用指南

`@hyperbot/sdk` 是服务端 HTTP 和 SSE 客户端，供自己的应用后端、脚本或桌面应用的可信进程使用。模型执行由部署中的 Python Jiuwen Worker 负责。需要在同一 TypeScript 进程中装配运行时和插件时，使用 [`@hyperbot/platform` 的嵌入入口](architecture.md)。

第一次接入可以直接运行[完整会话示例](sdk-first-app.md)。[方法索引](sdk-reference.md)列出当前版本每个公开方法的参数、重载和返回类型；[公共类型](../packages/contracts/src/index.ts)定义了消息、事件、附件、记忆和授权对象的字段。

## 安装和凭据

在自己的 Node.js 24 项目下载同一版本的 SDK 和 contracts。下面的 pnpm 配置让 SDK 解析到本地的 contracts 包，适用于一个新建的客户端目录。在已有工作区把 override 合并进现有配置。

```sh
gh release download v0.0.1 --repo Birfy/hyperbot --pattern 'hyperbot-sdk-*.tgz' --pattern 'hyperbot-contracts-*.tgz'
```

```yaml
# pnpm-workspace.yaml
overrides:
  "@hyperbot/contracts": "file:./hyperbot-contracts-0.0.1.tgz"
```

```sh
pnpm add ./hyperbot-sdk-0.0.1.tgz ./hyperbot-contracts-0.0.1.tgz
```

`new HyperbotClient(baseUrl, token, { origin })` 接受服务地址、应用凭据和可选的来源。应用配置了 origin 白名单时传入已登记的来源。浏览器 UI 使用自己的登录会话，由应用服务端调用 SDK。应用凭据绑定应用和用户，模型供应商及 Composio 项目密钥留在 Hyperbot 服务端。管理员签发与撤销凭据的步骤见[应用配置](getting-started.md#browser-applications)。

启动时先调用 `health()`、`currentUser()` 和 `capabilities()`。前两者确认服务与调用身份，后者提供部署启用的功能及可配置工具。某个 Bot 真正能调用的工具还受 Bot 设置、账号授权、当前对话和审批约束。

## 创建 Bot、自定义指令和模型

```ts
const bot = await client.createBot("Atlas", "用中文回复。先给结论，涉及文件时给出交付结果。");
const models = await client.listModels();
const profile = await client.getBot(bot.id);
await client.updateBot(bot.id, {
  instructions: "用中文回复。查资料时引用来源，缺少关键输入时问一个具体问题。",
  expectedVersion: profile.profileVersion,
});
```

`instructions` 设置该 Bot 的行为偏好，应用通过它定制角色。Agent Core 的上下文、工具描述和权限校验由运行时组装。要切换模型，从 `listModels()` 返回的目录选择可用 ID，调用 `updateBot` 传 `modelId`；传 `null` 恢复继承 Worker 默认模型。版本冲突时重新读取 Bot 并重新应用仍需要的修改。

## 选择发送入口和 steer

| 调用 | 适用场景 | 返回 |
| --- | --- | --- |
| `sendMessage(chat.id, input, key)` | 在指定私聊发送一条普通文本任务 | 单个 `Run` |
| `postMessage(chat.id, message, key)` | 实现聊天输入框，支持引用、附件、追加指令 | `MessageDispatch`，含已落库消息、runs 和可选 steering |
| `createRun(bot.id, input, key, options?)` | SDK 创建独立任务，可选绑定会话与附件 | 单个 `Run` |
| `steerRun(run.id, text, key, attempt)` | 已知目标运行和尝试编号，直接修正进行中的工作 | `RunSteeringReceipt` |
| `postGroupMessage(group.id, message, key)` | 群内选择 Bot、@ 多个成员或指定接力对象 | `GroupDispatch` |

要实现参考 Chat 的追加消息体验，对文本消息显式传 `steerIfActive: true`。服务会检查该会话是否有可 steer 的任务、调用权限和消息是否带引用或附件。收到 `steering` 后继续展示原 run；也要处理返回新 `runs` 的情况。回执的 `pending` 表示指令已登记；可用 `runSteering(run.id)` 查看是否变为 `received`。UI 以回执更新状态。

幂等键由客户端为一次**用户操作**生成，网络重试复用该键。新消息生成新键。会话 ID、run ID、attempt 和事件游标分别用于定位对话、执行、某次尝试和读取位置。

## 流式响应、断线和审批

`waitForRun(run.id, onEvent, signal)` 适合一次性等待，SDK 会对部分暂时性网络错误做有限重连。生产聊天界面先读快照，再从对应游标订阅。运行、群消息和审批收件箱有各自独立的游标。

```ts
const snapshot = await client.conversationRunSnapshot(chat.id);
// 先把 snapshot.runs 渲染到界面，再订阅这份快照之后的变化。
for await (const event of client.conversationEvents(chat.id, snapshot.eventCursor, signal)) {
  // 处理成功后保存 event.id；重连时传回本条流最后处理的位置。
  renderRunEvent(event);
}
```

`run.output_changed` 给界面提供增量预览；完成后用持久化的 `Run.output` 填充最终消息。用稳定的 run ID 替换流式气泡，重连时从快照恢复。想观察模型调用和工具阶段，使用 `executionEvents`；时长、失败阶段和模型用量分别见 `runSummary` 与 `runUsage`。

| 运行状态 | 应用应该做什么 |
| --- | --- |
| `queued`、`running` | 显示进度，允许用户追加指令或调用 `cancelRun` |
| `waiting_user` | 读取 `listActions(run.id)` 或订阅 `actionInbox`，展示真实问题或审批内容 |
| `waiting_computer`、`waiting_child` | 显示正在等待的资源或子任务，并继续订阅原 run |
| `succeeded` | 展示最终输出，读取并展示该 run 的交付文件 |
| `failed`、`interrupted`、`cancelled` | 保留已有消息并展示状态，用 `runSummary` 定位失败点 |

澄清用 `resolveAction(id, { decision: "answer", text })`；批准或拒绝分别用 `approve`、`deny`。审批取决于用户的实际选择。提交决定后继续跟踪同一个 run。客户端 `AbortSignal` 停止本地等待，用户显式停止服务器任务时调用 `cancelRun`。

## 记忆、上下文与附件

- **记忆**　`addMemory` 保存属于该 Bot 的记录，`listMemories`、`updateMemory`、`deleteMemory` 与 `memoryHistory` 负责管理。带 `expectedVersion` 的更新能识别并发编辑。用 `setMemoryCapture(bot.id, true)` 为 Bot 开启自动提取。获准的 Bot 可以主动调用 `search_bot_memory`。群内任务只能使用符合共享范围的记录。
- **上下文**　用 `runContext(run.id, attempt)` 读这次尝试的压缩策略、上下文片段和召回信息。普通会话使用运行时历史；宿主自带历史的接入方式见[宿主执行](api.md#trusted-host-execution)。
- **输入文件**　`uploadArtifact(name, blob, key, groupId?)` 返回文件 ID。把 ID 随消息传入。图片还需模型支持图像输入。引用旧消息时如需读取其中的文件，应显式传入获准的文件 ID。
- **结果文件**　`listArtifacts(run.id)` 返回可见制品，`downloadArtifact(id)` 返回标准 `Response`。读取 `arrayBuffer()` 可保存 PDF、图片和 PPTX 等二进制内容。交付失败时先看 `listResultDeliveries`，按返回状态重试投递。

```ts
const file = await client.uploadArtifact("brief.txt", new Blob(["Q4 priorities"], { type: "text/plain" }), randomUUID());
const dispatch = await client.postMessage(chat.id, { input: "概括附件", artifactIds: [file.id] }, randomUUID());
const task = dispatch.runs[0];
if (task) {
  const done = await client.waitForRun(task.id, undefined, signal);
  if (done.state === "succeeded") console.log(done.output);
}
```

## 群聊、连接器、自动化与电脑

| 能力 | 应用接入顺序 |
| --- | --- |
| 多 Bot 群聊 | 使用 application profile，`createGroup` → `addGroupMember` → `postGroupMessage`。传 `mentionedBotIds` 明确指定发言者，传 `handoffBotId` 指定接力成员。用 `groupChat` 与 `groupEvents` 同步群视图。[群聊语义](api.md#groups-and-handoffs) |
| Composio | `connectorToolkits` 找应用 → `connectToolkit` 取得授权链接 → 用户完成授权 → `connectionLinkStatus` 取得有效连接 → `listConnectionTools` 和 `grantConnection` 给该 Bot 授权。账号、工具名与群范围分别校验。[集成指南](automation.md) |
| 定时任务 / Webhook | 先用 `automationDestinations` 列出可投递目的地。用 `createSchedule` 或 `createWebhook` 建规则，再查 `scheduleHistory` 或 `webhookHistory`。定时配置使用本地时间和 IANA 时区。[示例](automation.md#schedules) |
| Bot Computer | `botComputer` 查询状态，`wakeComputer` 唤醒，`computerFrame` 取画面。人工操作前用 `takeOverComputer` 取得短期租约，完成后 `returnComputer` 让同一任务继续。[接管步骤](computers.md) |
| 外部应用自带执行上下文 | `submitHostExecution` 提交版本化任务，`hostExecutionEvents` 读取事件。需要宿主处理的工具使用 `claimHostTool`、`resolveHostTool`。重试带原任务 ID 和预期 attempt。[完整应用示例](../examples/trusted-host/README.md) |

## 错误处理和重试

SDK 的 HTTP 错误类型是 `HyperbotHttpError`，带 `status`、稳定的 `code` 和可选的 `feature`。网络错误和客户端主动中止可能以其他异常返回。按错误码决定操作，把授权、功能未配置、状态冲突和临时服务不可用分别展示给用户。写操作结果不确定时用原幂等键或记录的 run ID 查询。部署错误、文件交付和连接修复见[错误索引](errors.md)。

```ts
import { HyperbotHttpError } from "@hyperbot/sdk";

try {
  await client.getRun(runId);
} catch (error) {
  if (error instanceof HyperbotHttpError) {
    console.error(error.status, error.code, error.feature);
  } else {
    throw error;
  }
}
```

以上片段中的 `client`、`chat`、`signal` 来自你的应用，`renderRunEvent` 是应用的 UI 回调。JavaScript 的完整独立入口见[可运行会话示例](sdk-first-app.md)。
