# 从第一个 Bot 到自己的应用

| 你的目标 | 从这里开始 |
| --- | --- |
| 在 Mac 或 Linux 上和自己的 Bot 聊天 | 按下文从源码启动个人 Bot |
| 在 Linux x64 部署固定版本 | 按 [v0.0.1 安装指南](releases/v0.0.1.md)校验并解压服务端制品 |
| 给自己的产品加上 Bot | 从独立 Node 项目运行 [SDK 会话示例](sdk-first-app.md)，再读 [SDK 详细说明](sdk.zh-CN.md) |
| 修改工具、策略或存储 | 查看[插件扩展指南](extensions.md)和[包职责清单](architecture.md) |

## 启动个人 Bot

准备 Node.js 24、pnpm 11.25.0、Python 3.12 和支持工具调用的模型凭据。在新目录中执行：

```sh
git clone --branch v0.0.1 https://github.com/Birfy/hyperbot.git
cd hyperbot
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r packages/agent-core/worker/requirements.txt
cp -n .env.example .env
```

在本机的 `.env` 配置自己的 `DEEPSEEK_API_KEY`，然后运行 `pnpm bot:serve`。在第二个终端进入同一目录：

```sh
pnpm bot "你好"
pnpm bot "记住我喜欢简短的中文回答"
```

个人启动器管理本地凭据并复用同一段私聊。工具提出澄清或写入请求时，在终端确认；离开终端后可用 `pnpm bot --resume <run-id>` 回到等待中的任务。想在浏览器使用 Chat，请按[浏览器应用配置](getting-started.md#browser-applications)为前端服务创建应用凭据和独立登录口令。

## 按场景启用能力

| 场景 | 配置和可观察结果 |
| --- | --- |
| 私聊、记忆、上下文压缩 | 使用默认 `personal` profile。在 SDK 里可以新增、查询、编辑和删除 Bot 记忆。Bot 可以在后续私聊主动检索；自动提取需要为该 Bot 开启。当前请求的记录可通过 `runContext(run.id)` 查看。[SDK 示例](sdk-first-app.md) |
| 群成员和多 Bot 接力 | 用 `HYPERBOT_PROFILE=application` 启动服务，创建群并添加 Bot。由第一个 Bot 接手并把结果交给群内另一个 Bot。SDK 调用和无 @ 时的路由规则见[群聊示例](api.md#groups-and-handoffs)。 |
| 文件、图片和 PPTX | 通过 Chat 附件入口或 SDK 上传并把文件 ID 附到当前消息。配置 [PPTX 插件](extensions.md#powerpoint-file-generation)后，成功生成的文件通过原任务下载。图像理解还取决于所选模型的输入能力。 |
| 只跑沙箱，保持桌面休眠 | 先构建 `docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image` 再启动服务。沙箱处理显式授权的输入和输出；持久桌面与 Computer Shell 可独立配置。[沙箱](sandbox.md) · [Bot 电脑](computers.md) |
| 搜索网页或读取邮件 | 按[网页搜索](extensions.md#web-search)装配搜索提供方并授权工具。用自己的 Composio 项目密钥配置服务端，然后在 Chat 的 Connected apps 中连接账号。Gmail 查询可在原对话完成授权。[连接器设置](getting-started.md#browser-applications) |
| 定时任务和 Webhook | 指定执行 Bot 和原对话或群作为结果目的地，使用时区和幂等键。配置与投递示例见[自动化指南](automation.md)。 |

## 遇到问题时

- **Bot 说自己工具很少**　先查看 `client.capabilities()` 和 `client.listBotTools(bot.id)`，再检查 profile、Bot 的 grant 和连接账号。延迟发现的工具在模型调用 `tool_search` 后才显示完整参数。
- **模型有输出，Chat 没显示**　保存 conversation ID 和 run ID。用 `client.getRun(run.id)` 查看后台状态，再用 `client.conversationRunSnapshot(chat.id)` 查看该对话的持久结果，最后核对页面中的最终回复。GAIA Nightly 对成功任务也做页面比对。
- **Computer 导出失败**　查看工具返回的错误代码。文件路径、文件类型、读取超时及后端失败有各自的[处理方法](errors.md#desktop-file-export)。
- **升级现有实例**　先停止服务并[备份与验证](operations.md#backup-restore-and-migrations)，保留旧程序与数据备份。启动新版本后运行 `doctor` 并打开已有对话；回滚时恢复升级前的备份。
