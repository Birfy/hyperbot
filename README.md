# Hyperbot

Hyperbot 是基于 openJiuwen Agent Core 的 Bot 应用基座。TypeScript 服务管理 Bot、会话与任务状态，Python Worker 负责执行。应用通过版本化 HTTP、SSE 或 TypeScript SDK 接入，可独立提供聊天界面、任务工作台或自动化入口。

## 当前实现

- 可独立启动的本地 API 和真实 Agent Core Worker。启动命令默认使用 Agent Core 0.1.21 的 PersistentAgent。启用了电脑工具的任务使用 ReActAgent，支持截图、人工接管和交还。
- Bot 创建、私聊、独立任务、SQLite 异步队列和结果。任务提交需要幂等键。服务重启后重新领取待运行任务，并按已提交的终态和持久检查点恢复已开始的任务。
- 每个 Bot 独立的跨会话记忆，支持私有或群内共享、常用偏好和关键词召回。私聊按当前会话注入近期完成轮次。Agent 执行、历史压缩、记忆存储和召回是可替换的 TypeScript 接口。
- 每次运行提供可续接的状态 SSE，SDK 示例用相同接口提交任务和读取结果。
- 群成员包含真人和 Bot。群消息可以显式点名多个 Bot。指定一个接手 Bot 时，首个 Bot 先执行，接手 Bot 继承阶段结果并向原群交付一次最终回复。群级 SSE 可回放来自不同客户端的消息和任务状态。
- 应用登记与可撤销的服务端凭据。每条凭据绑定一个应用和一个本地用户，按应用范围、资源归属与群成员身份授权。
- 通用 Webhook 通过原始请求体验签，按规则与外部事件 ID 去重。入队、群触发记录和接收回执在同一事务提交。
- 定时任务支持单次、每天、工作日、每周、暂停和立即运行。日程按 IANA 时区计算，与 Webhook 共用队列和群结果投递。
- 每个 Bot 可配置工具。基座按工具定义校验输入，读取类工具直接执行，写操作需要审批。澄清和审批期间，同一个 Agent Core 任务暂停，其他 Bot 可以继续工作。
- 可选 Composio 连接器支持账号授权、工具授权和应用事件。外部工具使用绑定的连接，已批准的请求继续使用原授权记录。
- 每个 Bot 有固定的电脑身份。启用桌面后，Bot 可按需唤醒自己的 Linux 桌面，查看画面并操作浏览器。用户可临时接管，归还后原任务继续。
- 文本和 Markdown 产物由基座保存，可查询、下载，或显式发布到任务所在群。应用通过运行和群事件更新界面。
- 可选聊天参考插件提供 Bot 联系人、私聊、群成员、点名接力、待办、电脑预览、文件与自动化设置。
- 可选任务工作台可直接向 Bot 下发任务，按状态筛选，处理确认并下载结果。任务可关联到用户拥有的私聊会话。

基座监听回环地址，当前使用单实例运行队列。`HYPERBOT_API_TOKEN` 是实例管理者凭据。应用服务端使用登记的受限凭据。SSE 推送持久化的运行状态、流式回复和已提交的私聊与群聊消息。SQLite 提交后唤醒相应的订阅。断线时按最后一个事件 ID 回放，短轮询补齐其他 SQLite 连接写入的事件。SDK 的 `waitForRun` 遇到连接异常或临时网关错误时，按已接收的游标最多连续重连三次。自定义 SSE 客户端可用相同的游标自行续接。

无界面客户端可调用 `runEvents({ conversationId, runId }, cursor, signal)`，或使用 `GET /v1/events` 和 `Last-Event-ID`。两个过滤条件均可省略，也可同时提供。无过滤条件时，同一事件流按顺序提供当前应用有权查看的任务事件。群聊投递回执只向任务发起人开放。客户端可保存最后收到的事件 ID，断线后从该位置续接。 先调用 `runs({ includeEventCursor: true })` 可同时拿到列表与事件游标，再从该游标订阅。消息与群成员事件仍由各自的会话事件接口提供。

每个实例默认同时执行两个任务，可用 `HYPERBOT_MAX_ACTIVE_RUNS` 配置 1 到 16。基座通过 SQLite 事务领取运行并记录执行租约。同一 Bot 在同一私聊或群聊内按入队顺序执行。等待人工处理时释放并发名额，后续同一会话的任务仍排队。发起 Bot 完成交接后，接手 Bot 按自己的队列继续执行。

Worker 不可用时，未启动的任务留在 SQLite 的队列里。恢复后沿用原任务 ID 开始执行。已经开始的任务优先恢复已提交结果或有效的持久检查点，缺少恢复依据时标记为中断。依赖 ReActAgent 进程内会话的待处理动作会随原 Worker 退出终止。已提交的事件和产物仍可读取。

实例管理者可以用 SDK 的 `health()` 查询 Worker 是否就绪、执行名额和队列积压。Worker 暂不可用时，排队任务仍保存在基座。只要还有等待处理的任务，基座会在约一秒后重试。宿主意外退出后，只有确认尚未交给 Worker 或开始本地写入的已领取任务才会重新入队，保留原任务 ID 和排队顺序。已发出的任务通过持久化结果和受支持的续跑状态恢复，缺少相应记录时标记为中断。 PersistentAgent 将工具意图对应的暂停事件与待办一并提交。即使 Worker 响应丢失或基座重启，用户也能继续处理同一个待办，执行前仍会重新核对权限。Worker 的就绪和执行接口使用独立的回环凭据。Worker 以进程标识和执行 ID 绑定请求，同一进程保留三分钟的已完成请求回执，期间相同请求会返回同一结果。

Worker 调用超时时，基座按执行 ID 清理当次调用，发布中断状态时同时释放执行租约。超时尝试的旧请求会被拒绝。符合重试条件的自动化任务沿用原任务 ID，用新的执行 ID 重试。用户主动取消仍覆盖整个任务。升级基座和 Worker 后即可使用按执行 ID 的取消，旧 Worker 仍支持按任务取消。

## 本地运行

需要 Node.js 24、pnpm 11.25.0、Python 3.12 及 OpenAI 兼容模型端点。远程模型端点使用 HTTPS。

```sh
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r workers/agent/requirements.txt
test -f .env || cp .env.example .env
```

在 `.env` 中填 `HYPERBOT_MODEL`、`HYPERBOT_MODEL_URL` 和 `HYPERBOT_MODEL_KEY`。默认按单用户使用，在仓库根目录启动个人 Bot。

```sh
pnpm bot:serve
```

启动器在本机生成临时凭据，先完成 SQLite 迁移，再启动 Worker 和基座。Worker 冷启动未就绪或运行中意外退出时，启动器最多连续尝试恢复三次，基座会保留排队任务。数据默认写入 `data/personal`，可用 `HYPERBOT_PERSONAL_DIR` 指定目录。启动器优先使用 `.venv/bin/python`，可通过 `HYPERBOT_PYTHON` 指定其他 Python 3.12 环境。

正常退出时，个人启动器先关闭基座，再停止 Worker。基座停止接单和调度，撤销人工接管租约，并给在途执行 25 秒提交检查点和结果。超过等待时间后，基座按执行 ID 通知 Worker 停止该次执行。重启后，尚未分发的任务沿用原 ID 继续排队，已分发的任务按持久记录恢复或标记中断。外部写入结果不明时不会自动重放。

在另一个终端发消息。

```sh
pnpm bot "帮我把今天要做的事排个优先级"
```

首次启动会创建一个助手和一个私聊。重启后会沿用 Bot、私聊记录和 Bot 记忆。交互终端会显示澄清问题和待审批内容。任务需要稍后处理时，可用 `pnpm bot --resume <任务 ID>` 查回原任务。

自定义应用也可以通过 `createBot` 的 `enabledTools` 选项在创建时启用工具。具备 Bot 权限的客户端可从 `GET /v1/capabilities` 的 `botTools` 字段获取当前部署可启用的工具名称。基座在同一事务保存 Bot、固定电脑身份与初始工具配置。

支持 `bot-creation-idempotency` 的基座可通过 `createBot` 的 `idempotencyKey` 选项安全重试创建。HTTP 客户端使用 `Idempotency-Key` 请求头。相同用户和应用用同一键重试相同请求时，返回原 Bot 的当前资料，沿用同一台电脑。用同一键提交不同配置会返回 `409`。

个人提示词借鉴 OpenMausBot 对常驻角色、对话习惯和任务数据的区分。助手先给结果，用现有资料消除小疑问，在缺少关键决定时才发起澄清。只在工具确认后汇报已完成的操作。自动化按已配置的格式交付，事件字段只提供任务数据。用 `pnpm test:modelarts` 通过真实模型回归这些行为。[OpenMausBot 提示词装配](https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/server/system-prompt.ts) [OpenMausBot 对话习惯](https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/server/reply-habits.ts)

### 独立部署基座

接入自定义应用或启用多用户时，可以分别部署基座和 Worker。运行两次 `openssl rand -hex 32` 生成不同的 `HYPERBOT_API_TOKEN` 和 `HYPERBOT_WORKER_TOKEN`。在各终端加载同一份配置。

```sh
set -a
. ./.env
set +a
```

先启动 API 并等待监听提示，确认 SQLite 迁移完成，再在另一个终端启动 Worker。

```sh
pnpm start
```

```sh
.venv/bin/python workers/agent/worker.py
```

分步部署时，也可以在服务停机期间运行 `pnpm start --migrate-only`，迁移和存储校验完成后进程会退出。

SDK 示例本身可以作为独立的无界面客户端。

```sh
pnpm example "给我列出三项产品发布前的检查"
```

独立 TypeScript 应用可以从同一个候选构建的 `typescript-sdk` 制品下载 SDK 和契约包。把两个文件放到应用目录，在 `pnpm-workspace.yaml` 中指定 SDK 依赖的本地契约包，再执行离线安装。

```yaml
overrides:
  "@hyperbot/sdk>@hyperbot/contracts": "file:./hyperbot-contracts-0.1.0.tgz"
```

```sh
pnpm add --offline ./hyperbot-contracts-0.1.0.tgz ./hyperbot-sdk-0.1.0.tgz
```

安装后从 `@hyperbot/sdk` 导入 `HyperbotClient`，用基座 URL 和获准的 API 凭据创建客户端。

API 默认监听 `127.0.0.1:8701`，Worker 使用 `127.0.0.1:8702`。数据默认保存在 `data/hyperbot.sqlite`。`HYPERBOT_DB` 可指定数据库路径。修改 Worker 端口时同时设置 `HYPERBOT_WORKER_PORT` 和服务端的 `HYPERBOT_WORKER_URL`。

独立部署时，先停止基座，再停止 Worker。基座给在途执行 5 秒提交检查点和结果，再按执行 ID 通知 Worker 停止剩余执行。

`pnpm bot` 也可以连接独立基座。设置 `HYPERBOT_API_URL` 和获准的 API 凭据。已存在多个 Bot 时，用 `HYPERBOT_BOT_ID` 选择要聊天的 Bot。个人模式的数据可在停止启动器后用同一 SQLite 路径打开，例如 `HYPERBOT_DB=data/personal/hyperbot.sqlite pnpm start`。

### 运行诊断

基座默认用 `HYPERBOT_LOG_LEVEL=info` 在标准输出记录任务状态变化和投递尝试。按 `runId` 可关联 Bot、会话、触发规则、执行租约和结果引用。`elapsedMs` 表示距上一条运行状态事件的时间，投递记录使用本次投递耗时。外部 Webhook 事件 ID 以 SHA-256 摘要记录。日志不含消息正文、请求头和上游错误正文。Worker 输出含运行 ID 的错误分类，并在导入前关闭 Agent Core 的默认详细日志。

租约释放后，终态和投递日志仍可按尝试编号关联最近一次领取的 `executionId` 和 `workerId`。Python Worker 的执行错误也包含这两个标识。升级时会保留当前活跃租约的关联。

用 SDK 的 `runSummary` 查询当前失败阶段，用 `events` 查看旧尝试的阶段和错误。自动化运行记录也会返回失败阶段，群投递问题通过 `listResultDeliveries` 查询。可信云端验收会上传脱敏诊断记录。

### 备份与恢复

使用默认个人启动器时，将备份命令的 `HYPERBOT_DB` 设为 `data/personal/hyperbot.sqlite`。

先让该实例的 Bot 电脑休眠，再正常停止基座。基座与备份命令共享数据目录锁，防止边写边复制。命令从 SQLite 复制一份完整数据库，按数据库中的产物记录复制文件，并核对数据和桌面归档的 SHA-256。进程异常退出后系统会释放目录锁。[Node.js SQLite 备份接口](https://nodejs.org/docs/latest-v24.x/api/sqlite.html#sqlitebackup-sourceDb-path-options)

```sh
HYPERBOT_DB=data/hyperbot.sqlite HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local \
  pnpm backup create /backup/hyperbot-2026-11-29
pnpm backup verify /backup/hyperbot-2026-11-29
HYPERBOT_DB=/srv/hyperbot-restored/hyperbot.sqlite HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local \
  pnpm backup restore /backup/hyperbot-2026-11-29
```

内置 Docker 档案适配器使用 `HYPERBOT_DESKTOP_IMAGE` 指定兼容镜像。恢复在目标 Docker 引擎中按原 `computer_id` 重建各自独立的用户目录卷。同名已有卷会保留，恢复命令会提示换用空目标。纯无界面部署可省略桌面档案适配器和 `HYPERBOT_DESKTOP_IMAGE`，此时 `desktopProfiles: null` 表示备份只包含数据库与产物。临时关闭桌面工具时，仍可用档案适配器备份已存在的卷。[Docker 卷备份与恢复](https://docs.docker.com/engine/storage/volumes/#back-up-restore-or-migrate-data-volumes)

切换电脑后端时，用源配置备份，再用目标配置恢复到新数据目录。服务端扩展可提供 `desktopArchives`，声明适配器 ID、版本、导出格式和可导入格式。备份记录格式、每台电脑的原 ID 和档案摘要。Docker 的档案格式为 `desktop-home-tar-v1`，包含与桌面用户目录相对的路径。已发布的旧 Docker 备份可直接恢复。恢复中断后使用原目标适配器的 ID、版本和配置重试。切换后逐 Bot 确认文件和浏览器档案可用。浏览器无法恢复原登录凭据时，可由获准用户接管并重新登录。

恢复使用新数据库路径，最后才发布数据库。恢复中断时，用同一个备份和目标路径重新运行命令。旧产物没有登记摘要时，恢复会将备份中已验证的 SHA-256 写进目标数据库。数据库已发布但恢复标记仍在时，命令会再次核对产物的 SHA-256，并将外部记忆后端的条目、修订和删除记录与备份比对。数据缺失或校验失败会保留标记，基座仍保持离线。完成后，将基座的 `HYPERBOT_DB` 指向恢复的数据库，并按原部署配置 Worker、模型和连接器凭据。备份内含应用数据、Webhook 密钥和浏览器档案，请存放在受控目录。

### 切换记忆与产物后端

停掉源基座，用源部署的配置创建备份。备份使用统一格式保存 Bot 记忆、修订历史、删除记录和有校验和的原始产物。恢复时指定目标扩展和新的数据目录。Bot、记忆、任务、文件及群引用沿用原有 ID，源数据保留。

```sh
HYPERBOT_DB=/srv/hyperbot/source/state.sqlite HYPERBOT_SERVER_EXTENSION= \
  pnpm backup create /backup/hyperbot-portable
pnpm backup verify /backup/hyperbot-portable
HYPERBOT_DB=/srv/hyperbot/target/state.sqlite HYPERBOT_SERVER_EXTENSION=/srv/hyperbot/storage.mjs \
  pnpm backup restore /backup/hyperbot-portable
```

启动目标基座时沿用恢复所用的扩展配置。已绑定的后端 ID 或版本变更时，请用匹配的源扩展创建新备份，再恢复到目标。回到内置 SQLite 记忆或本地文件产物时，在目标扩展中省略对应适配器。若导入中断，使用同一个备份、目标路径和后端配置重试。目标基座在恢复完成后才开放。临时关闭 Bot 记忆会保留原后端绑定，备份时仍使用原记忆适配器。

## 选择部署能力

服务端扩展可以在仓库外开发。从与基座同一提交的 `typescript-server-extensions` 制品取得 `@hyperbot/core` 和 `@hyperbot/contracts`。把两个包放在扩展项目中，在 `pnpm-workspace.yaml` 指定本地契约包，再执行离线安装。

```yaml
overrides:
  "@hyperbot/core>@hyperbot/contracts": "file:./hyperbot-contracts-0.1.0.tgz"
```

```sh
pnpm add --offline ./hyperbot-contracts-0.1.0.tgz ./hyperbot-core-0.1.0.tgz
```

从 `@hyperbot/core` 导入 `ServerExtensionV1`，把扩展编译为 ESM。部署时保留扩展自己的依赖目录，并用扩展配置指向编译后的入口文件。

`HYPERBOT_DISABLED_FEATURES` 接受逗号分隔的能力 ID，启动时校验。空值沿用默认装配，例如设置 `HYPERBOT_DISABLED_FEATURES=webhooks,bot-memory` 可保留私聊、群聊和定时任务，同时关闭 Webhook 与 Bot 记忆。

### 服务端扩展

将可信的本地 ESM 模块路径填入 `HYPERBOT_SERVER_EXTENSIONS`，值为 JSON 数组，例如 `["/srv/hyperbot/memory.mjs","/srv/hyperbot/tools.mjs"]`。原有的 `HYPERBOT_SERVER_EXTENSION` 单模块配置可继续使用，也可与数组一起加载。每个模块默认导出 `@hyperbot/core` 的 `ServerExtensionV1`，声明 `apiVersion: 1`、稳定的 `id` 和 `version`。基座启动时检查接口并拒绝重复模块 ID 或冲突端口。不同模块提供的 `toolProviders` 可以合并，工具名须唯一。基座、独立桌面进程和备份命令使用同一套装配规则。

```js
export default {
  apiVersion: 1,
  id: "briefing",
  version: "1",
  memoryRetriever: {
    retrieve(_input, candidates) {
      return candidates.filter(({ pinned }) => pinned).slice(0, 3).map(({ text }) => text);
    },
  },
};
```

| 扩展端口 | 装配行为 |
| --- | --- |
| `identity`、`authorization` | 身份适配器将外部凭据映射到已登记的应用凭据。权限策略可收紧每个应用和主体的能力。基座继续校验来源、凭据撤销、资源所有权及群成员。 |
| `messageRouter`、`handoffPolicy` | 路由器决定普通群消息由哪些群内 Bot 执行。显式接力使用提交的 Bot，接力策略在派发和执行时检查同群交接。重复请求沿用已保存的路由。 |
| `contextCompressor`、`memoryRetriever` | 在获准的历史和记忆范围内处理上下文。压缩策略的 ID、版本与引用留在该次运行的记录中。记忆检索插件出错时，新任务从同一批获准记忆中用内置关键词策略重新选取。续跑时无法验证原记忆的任务会标记为中断。 |
| `memoryStore`、`artifactStore` | 各自声明 ID、版本和 `open(dataDirectory)`。适配器使用分配给该数据目录的存储，提供运行时读写和可重复的离线导入。SQLite 继续保存任务和产物元数据。 |
| `computerBackend` | 提供桌面生命周期、截图、输入和可选的文件传输。可直接装配到基座，也可装配到独立桌面进程。独立进程的 v1 协议要求 1024×768 和文件传输。模块 ID、版本及可选的 `checkpointRevision()` 用于验证暂停任务能否在当前后端续跑。 |
| `desktopArchives` | 由备份和恢复命令离线调用。适配器导出指定电脑的档案，检查目标是否空闲，并可安全续作同一批未完成的恢复。 |
| `localTools`、`toolProviders` | 替换内置本地工具或添加新的工具。Bot 按工具名启用。审批和续跑核对工具版本、参数结构和实现绑定。工具提供方可通过 `implementation: { id, version }` 声明扩展内唯一的实现 ID 和独立版本。升级同一扩展中的其他提供方时，未升级工具的待审批任务可以续跑。未声明独立版本的提供方使用扩展版本。提供方版本、工具版本或参数结构发生变化时，旧审批随原任务中断，新任务重新确认。 |
| `connectorTransport` | 替换 Composio 的连接、工具执行和事件传输实现。继续使用 `HYPERBOT_COMPOSIO_TOOLKITS` 声明工具及触发权限，并配置 `HYPERBOT_PUBLIC_URL`。使用自定义传输时由该模块配置自身凭据。与既有账号和权限兼容的实现可继续使用原连接。传输 ID 或版本变化会中断基于旧实现的未完成调用，保留审批记录和授权。 |
| `scheduleSource`、`webhookIngress` | 定时来源可基于内置队列筛选候选规则。Webhook 适配器验证原始请求。基座统一管理规则、目标权限、时间检查和去重。 |
| `resultPublisher` | 使用事务中的群消息提交函数投递结果。回执保留投递实现的 ID 和版本，投递失败可用原结果重试。 |

部署扩展后重启基座。应用、Bot、已入队请求和回执延续原数据库中的身份及记录。应用权限在执行前和续跑时重新核对。扩展模块运行于基座进程，由部署者安装。

升级时，缺少实现标识的旧本地工具审批会中断，需要发起新任务重新确认。历史审批记录、任务和已保存的文件仍会保留。

| 能力 ID | 关闭后的行为 |
| --- | --- |
| `group-chat` | 关闭群聊和依赖群聊的接力、群投递。私聊和直接任务继续运行。 |
| `bot-handoff` | 关闭群 Bot 接力和接手重试。群内点名仍可触发单个或多个 Bot。 |
| `bot-memory` | 停用记忆管理、召回和模型记忆提议。保留已有条目。 |
| `context-history` | 本轮仍使用当前输入，运行时停用历史上下文。会话历史与既有快照仍可读取。 |
| `local-tools` | 停用内置 UTC 时间、用户澄清和文本文件保存工具。已保存的文件可继续读取。 |
| `schedules` | 暂停定时轮询和日程入口。保留规则与运行记录。 |
| `webhooks` | 关闭通用 Webhook 管理和接收入口。此前已接收的独立任务仍可执行。 |
| `desktop-cua` | 停用桌面操作与接管。每个 Bot 的电脑 ID 和持久卷仍保留。 |
| `app-connections`、`connector-triggers` | 分别关闭 Composio 连接和事件触发。关闭连接会同时关闭事件触发。 |

从 `GET /v1/capabilities` 发现当前安装及凭据可用的能力。调用关闭的模块入口或给触发器指定关闭的投递目标时，基座返回 HTTP `503`、错误码 `capability_unavailable` 和具体 `feature`。仍启用的自动日程可记录本次因投递能力关闭而未执行的结果。重启时，仍依赖已关闭能力的未完成任务或无法续跑的审批会标记中断，历史状态和产物随原 ID 保留。

## 启动聊天参考插件

聊天插件是可单独启动的本地应用。基座启动后，用管理者 SDK 为用户签发一个包含 `bots`、`groups` 和 `computers` 范围的应用凭据。需要在聊天界面授权 Composio 时，一并添加 `connections`。将范围受限的凭据放入忽略提交的 `.env`，变量名为 `HYPERBOT_CHAT_CREDENTIAL`。再用 `openssl rand -hex 32` 生成独立的 `HYPERBOT_CHAT_ACCESS_KEY`。登录页用访问密钥开启浏览器会话，基座凭据留在插件服务端。

发送回执丢失时，在同一标签页刷新后重试相同消息、点名和附件，会继续使用原幂等键。标签页只保留请求指纹和幂等键，收到回执后清除该记录。

```sh
pnpm build:chat
pnpm chat
```

浏览器打开 [本地聊天插件](http://127.0.0.1:8710) 并登录。左侧创建 Bot 或群聊。私聊可在历史会话间切换。群内从成员面板添加 Bot 和真人，在编辑区按 `@` 打开点名选择器，选择一个 Bot 后可指定接手 Bot。审批、接管请求和文件随任务显示，也可从「待我处理」返回原任务。桌面按 Bot 分开，从私聊标题或群内任务卡打开。[OpenMausBot 快速导览](https://docs.openmausbot.com/docs/getting-started/quick-tour)

插件默认使用 `HYPERBOT_API_URL=http://127.0.0.1:8701`，只在 `127.0.0.1` 监听。它通过公开 SDK 调用基座，私聊历史、群消息和任务状态随基座持久化。同一账号在多个标签页首次同时打开同一个 Bot 时会进入同一个私聊。点击「新会话」后如果回执丢失，可在同一标签页重试并进入已经创建的会话。聊天和工作台在临时网关错误关闭浏览器事件流时，会从最后收到的事件继续订阅。

### 启用多用户

独立部署基座后，按[应用登记与凭据](#应用登记与凭据)为每位用户签发应用凭据，给每人生成独立访问密钥。将账号数组保存到服务端的 `.env.chat-accounts.json`，并将文件的绝对路径填入 `HYPERBOT_CHAT_ACCOUNTS_FILE`。使用该配置时，登录页填写各自的访问密钥。每个浏览器会话用所属用户的凭据访问基座，群消息、待办和私聊均按该身份授权。在浏览器退出时，该会话的事件流会立即关闭。

```json
[
  { "credential": "<Alice 的应用凭据>", "accessKey": "<Alice 的独立访问密钥>" },
  { "credential": "<Bob 的应用凭据>", "accessKey": "<Bob 的独立访问密钥>" }
]
```

会话只在当前插件进程中保存，重启后重新登录。用户账号和群成员关系由基座保存。未配置账号文件时，聊天插件用 `HYPERBOT_CHAT_CREDENTIAL` 和 `HYPERBOT_CHAT_ACCESS_KEY` 提供单用户访问。

## 启动任务工作台

为工作台注册应用并签发用户凭据，在 `.env` 设置 `HYPERBOT_TASK_CREDENTIAL`。用独立随机值设置 `HYPERBOT_TASK_ACCESS_KEY`。多人共用工作台时，使用同一账号文件格式并设置 `HYPERBOT_TASK_ACCOUNTS_FILE`。使用 `bots` 范围创建独立任务和关联私聊会话，添加 `groups` 可查看有访问权限的群任务，添加 `computers` 可在任务里打开自己的 Bot 电脑。

```sh
pnpm build:task
pnpm task
```

浏览器打开 [本地任务工作台](http://127.0.0.1:8720) 并登录。选择 Bot 新建任务，可选关联已有会话或新建会话。工作台用同一份基座记录显示运行状态、执行记录、待办、接力关系与交付文件。给同一用户签发聊天和工作台凭据后，可以在聊天里回答任务提出的问题，再回到工作台继续审批和下载。「待我处理」会同步其他获准应用的操作，可直接打开原任务中的澄清、审批或接管卡。停止任务、打开电脑和发布文件仍按基座权限处理。

用任务详情链接可以直接打开原任务。暂时读取失败时，可在原链接中选择「重试任务详情」。工作台会继续订阅当前打开的已归档任务，在其他应用重试后更新同一页的执行记录和结果。 新任务与状态变化会更新列表。展开早期任务时，列表保留当前位置，可手动刷新。旧版基座继续使用轮询。 接力的上游任务页也会显示接手 Bot 的最终回复投递状态，可就地重试，并保留上游的阶段文件。

创建会话或提交任务的回执丢失时，可以在同一标签页刷新并按原设置重试。工作台会沿用原幂等键，复用已创建的会话和任务。通过 SDK 调用 `createConversation(botId, key)` 或向 `POST /v1/conversations` 发送 `Idempotency-Key`，可取回首次使用该键创建的私聊。指定 `reuseExisting: true`，基座会在一个事务中选择最近的现有私聊，必要时才创建。省略这两个选项时，每次调用都会创建新会话。

其它应用可用 SDK 的 `runs` 查询任务列表并分页，`runSummary` 获取当前用户可见的任务详情。向 `createRun` 传入可选的会话 ID 时，基座校验会话和 Bot 都归当前用户，且该会话属于所选 Bot。

## Bot 资料

Bot 所有者可在聊天插件的设置中编辑显示名称、角色指令和头像。应用可通过 SDK 的 `getBot`、`updateBot`，或 `GET`、`PATCH /v1/bots/{id}` 管理资料。更新时携带上一次读取的 `profileVersion` 作为 `expectedVersion`，可避免覆盖其他客户端的修改。

头像用 Base64 编码的 PNG 上传，最长边 256 像素，最多 40 KiB。传 `avatar: null` 移除头像。SDK 的 `botAvatar(botId)` 供所有者读取，`botAvatar(botId, groupId)` 供群成员读取群内 Bot 的头像。群成员仍按各自权限访问 Bot 的其他资源。

修改资料沿用 Bot 和电脑的原有 ID。运行记录中的 `botProfileVersion` 表示入队时选定的名称和指令版本。任务从等待中恢复时继续使用该版本，新提交的任务采用当前版本。

## 应用登记与凭据

管理者可用 SDK 登记应用、指定能力和允许的 HTTP 来源。来源按协议、主机和端口核对。设置来源列表后，应用服务端在每次指令、查询和订阅请求中发送配置好的 `Origin`。空列表适用于无需声明来源的无界面应用。浏览器使用插件会话，应用凭据存放在服务端。来源限制与凭据、应用能力和资源权限共同生效。[Web Origin 定义](https://html.spec.whatwg.org/multipage/browsers.html#concept-origin)

```ts
const origin = "http://127.0.0.1:8710";
const app = await admin.createApplication("Chat", ["bots", "groups", "computers"], { allowedOrigins: [origin] });
const { token, credential } = await admin.createAppCredential(app.id, user.id, "Chat 本地实例");
const client = new HyperbotClient(baseUrl, token, { origin });
```

聊天和任务工作台分别用 `HYPERBOT_CHAT_ORIGIN` 与 `HYPERBOT_TASK_ORIGIN` 配置所登记的来源。管理者可用 `listApplications`、`setApplicationOrigins` 和 `listAppCredentials` 查看或更新接入配置。签发时返回明文 token，清单只显示凭据 ID、所属用户、标签和状态。已有的 `issueAppCredential` 继续提供只返回 token 的签发方式。

轮换时先签发替代凭据，再用 `revokeAppCredential(app.id, credential.id)` 撤销旧凭据。撤销会关闭旧凭据的事件流和电脑接管。已受理任务继续按应用和用户的授权运行。停用整个应用会终止其尚未完成的任务，可能已发出的工具操作会标为待核对。其他获准应用仍可读取保存的历史和产物。

### 工作空间与邀请

每个本地账号、服务主体和应用登记归属一个工作空间。升级后，已有数据沿用稳定的 `local-workspace`。部署者可创建新的工作空间和应用，并为首位管理员生成邀请。已登记到该空间且具备 `workspace` 能力的客户端，可由空间管理员用来查询成员和登记应用、邀请及撤销成员。

```ts
const workspace = await admin.createWorkspace("晨报组");
const app = await admin.createApplication("晨报工作台", ["workspace", "bots", "groups"], { workspaceId: workspace.id });
const invite = await admin.inviteWorkspaceMember("晨报组管理员", app.id, { workspaceId: workspace.id, role: "admin" });
const accepted = await HyperbotClient.acceptWorkspaceInvitation(baseUrl, invite.token);
const workspaceAdmin = new HyperbotClient(baseUrl, accepted.token);
```

邀请在 24 小时内可兑换一次，绑定同一空间中已登记的目标应用。应用要求来源时，兑换请求也须匹配。邀请和凭据的明文在签发时返回，管理清单只显示记录和状态。用 `revokeWorkspaceInvitation` 可撤销尚未兑换的邀请。用 `removeWorkspaceMember` 撤销成员时，基座立即停用该成员的访问，并收尾其未完成任务。历史与产物保留，其他成员按现有权限访问。

### 跨应用共享 Bot 与文件

Bot 所有者可以用 `shareBot(botId, applicationId, userId)` 给同一工作空间的指定主体和应用授权。接收者可发起独立任务或打开自己的私聊，使用 Bot 明确共享的长期记忆。私聊和任务按接收者及获准应用隔离。管理资料、编辑记忆、操作桌面、加入群和配置自动化仍使用所有者权限。撤销共享会终止依赖该授权的未完成私聊或独立任务，原 Bot 和其他应用的授权继续有效。

任务发起人可以用 `shareArtifact(artifactId, applicationId, userId)` 共享单个文件。接收者通过 `listSharedArtifacts` 查找并下载该文件，源任务、私聊和群权限继续按原规则检查。可独立撤销每条文件共享。

### 无界面服务主体

用 `createServicePrincipal(name, operatorId?)` 为自动化登记独立身份，再用该身份的 ID 签发应用凭据。服务可拥有自己的 Bot、私聊和群，并通过 API、定时任务和签名 Webhook 提交任务，订阅进度和读取产物。群成员清单和发言会标记服务主体。

```ts
const reviewer = await admin.createUser("审批人");
const service = await admin.createServicePrincipal("晨报服务", reviewer.id);
const app = await admin.createApplication("晨报自动化", ["bots", "groups", "computers"]);
const token = await admin.issueAppCredential(app.id, service.id);
const automation = new HyperbotClient(baseUrl, token);
```

每个服务可指定一名真人处理人。处理人用自己的凭据和具备相应能力的应用读取任务与私有产物、取消任务、处理澄清和审批。群任务还要求处理人是该群成员。任务级电脑接管同样要求 `computers` 能力，处理人接管后才能查看服务 Bot 的桌面画面。服务凭据走服务端 API。聊天插件和任务工作台登录、人工审批和电脑接管使用真人凭据。

需要人工处理的任务会停在 `waiting_user`，直到处理人完成操作或行动请求到期。管理者可用 `setServiceOperator(service.id, reviewer.id)` 指定或更换处理人，传 `null` 撤销。更换会使旧处理人的接管租约失效。审批和答复结果会记录实际处理人及时间。

## 会话与消息

私聊和群聊使用相同的消息契约。用 SDK 的 `conversation` 和 `conversationMembers` 获取会话类型、成员和角色，再用 `postMessage(conversationId, message, key)` 发送消息。私聊自动交给选定 Bot，群聊可用 `mentionedBotIds` 点名。返回值包含已提交的消息和关联运行。会话消息的幂等键按会话和发信人检查。

用 `conversationChat` 加载近期消息和相关任务，以返回的 `eventCursor` 启动 `messageEvents`，即可收到同一会话后续提交的消息。用 `before` 加载更早的历史，或用 `conversationMessages` 从指定消息向后读取。支持 `conversation-run-events` 的基座可用同一个 `conversationEvents` 接口订阅私聊和群聊的任务进度。支持 `conversation-run-snapshot` 时，打开私聊可先用 `conversationRunSnapshot` 读取任务及其游标，再用这个游标启动 `conversationEvents`。消息事件与任务事件使用各自的游标。移除成员或撤销应用授权会停止相应访问。

消息可以引用当前用户有权使用的文件。群聊引用该群已发布的文件。私聊可以引用自身产物、已获授权的群文件或显式共享给当前应用和账号的文件。执行时再次校验引用权限。

暂停任务续跑前也会复核原附件。若文件失去访问权限，任务会以 `input_artifact_context_unavailable` 中断。原文件及已交付产物的访问继续遵循各自的授权。

聊天插件可从私聊交付文件、群消息附件或群文件列表选择「引用」。预览暂时无法加载时，可以在同一对话框重试，也可以直接下载。任务工作台可从输入文件或结果文件选择「用此文件新建任务」。SDK 可用 `createRun(botId, input, key, { artifactIds, conversationId })` 提交文件引用，省略 `conversationId` 即创建独立任务。通过 `listInputArtifacts` 可查当前仍有权取用的文件。Agent 可直接读取获准的文本附件，二进制附件可在支持文件传输的 Bot 电脑中按审批流程打开。

用 `postMessage(conversationId, { input, replyToMessageId }, key)` 引用同一会话中的既有消息。历史和消息事件会附上作者及摘录，聊天插件可以从消息旁选择引用。Bot 会收到这条明确选中的历史消息，即使它已超出近期上下文。源消息附带的文件仍按文件引用流程授权。

数据库升级保留原会话和群消息 ID、群事件游标及任务关联。已有私聊输入和回复从运行记录重建。原 SDK 的 `sendMessage`、`postGroupMessage` 和进度订阅继续可用，新应用可以按 `conversation-messages` 能力使用统一接口。

PersistentAgent 为同一会话与 Bot 复用 Agent Core 会话 ID。运行仍有独立的请求 ID 和检查点，已保存的待审批运行沿用原会话 ID 恢复。每次新运行从已授权的历史构建上下文，群聊以触发消息为截止点。独立任务使用自己的运行 ID 作为会话 ID。

## 接入群聊应用

用管理者 SDK 客户端注册用户与应用，并为用户签发凭据。`bots` 用于管理用户自己的 Bot、私聊和记忆，`groups` 用于用户所在的群，`connections` 用于应用连接、工具与事件，`computers` 用于用户拥有的 Bot 电脑。凭据返回一次，由应用服务端保管。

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

群主可加入其他本地用户、服务主体和自己拥有的 Bot。`listGroupMessages` 用消息 ID 翻页至当前群尾，`groupEvents` 用事件 ID 恢复订阅。群运行使用本群可见消息。私聊历史和 Bot 私有记忆只用于相应的私有执行。

需要实时刷新成员列表的客户端可以调用 `groupEvents(groupId, cursor, signal, true)`，或在群事件接口加 `?include=members`。收到 `group.members.changed` 后重新请求成员列表。聊天插件会同步更新点名选项并移除失效选择。

移除群成员时，基座会终止该用户在本群发起的未完成任务，或终止使用该 Bot 的本群任务及接力。重新加入时，原任务不会自动续跑，已交付记录仍保留。

配置接手 Bot 后，父阶段可以通过 `delegate` 提交接手指令、摘要和选中的文件 ID。接手任务使用自己的 Bot 配置，通过 `read_artifact` 读取获准文件。纯文本接力转发阶段摘要。接手失败后，原发起人可用 `retryHandoff` 以相同的接手任务 ID 重新执行已保存的交付输入。重试请求支持幂等键。

接手任务的 `runSummary` 通过 `canRetryHandoff` 告知当前应用是否可以重试。宿主重启或 Worker 断连、超时后，符合重试条件的接手任务也可用原交接输入恢复。接手阶段已有外部写入、桌面输入或结果未知的工具调用时，重试会被挡住。任务工作台可在上游任务和接手任务之间切换，并打开仍获准查看的阶段文件。

发布文件会在原群生成一条附件消息。群成员可以通过 `listGroupArtifacts` 获取可引用的文件，并在 `postGroupMessage` 的 `artifactIds` 中引用。`listInputArtifacts` 返回当前用户可查看的运行输入文件。未经群发布的阶段文件可交给接手任务，由原运行发起人管理。聊天和任务工作台提供文本及 Markdown 的纯文字预览，二进制文件可下载。SDK 的 `previewArtifact(id)` 与 `downloadArtifact(id)` 使用相同的权限，只返回 UTF-8 文件开头最多 64 KiB 的内容，并通过 `truncated` 标明是否有省略。

文件发布失败后，原发起人回到任务就能看到待投递的文件，通过「重试投递」补发已保存的文件。发布成功后，群内只会出现一条对应的附件消息。原发起人使用 `follow=1` 订阅单任务时，可收到 `run.delivery_changed` 并重新读取投递回执。工作台据此更新当前打开的任务，包括从聊天补发的结果。

`events`、`conversationEvents` 和 `groupEvents` 支持用最后处理的事件 ID 续订。对单任务开启 `GET /v1/runs/{id}/events?follow=1` 或 `events(runId, cursor, signal, { follow: true })` 后，可在同一订阅窗口中继续接收终态之后的新事件。连接窗口结束后，用已收到的事件 ID 续订。运行流的 `run.output_changed` 与群流的 `group.run.output_changed` 携带相同的输出版本 `change.revision`。新写入的群运行状态与流式输出事件携带 `attempt`，客户端可据此丢弃落后于当前尝试的状态和回复。将 `change.delta` 中的文本追加到预览，收到 `null` 时清除预览。`getRun` 和 `groupChat` 快照返回 `outputPreview` 和 `outputRevision`。基座从 Agent Core 接收回复片段，并在任务暂停或结束时清空预览。群聊最终回复以 `group.message.created` 提交。

群聊路由和特定 Bot 身份参考 [JiuwenSwarm 的 SwarmChat 桥接实现](https://github.com/openJiuwen-ai/jiuwenswarm/blob/7204757428f34c65330ba1465a673126bc6e4f5e/jiuwenswarm/server/jiuwenmate/swarmchat/bridge.py)。群聊呈现和可追踪委派参考 [OpenMausBot 的群组与协作说明](https://docs.openmausbot.com/docs/features/chat-and-teams)。

## Bot 记忆

在 Bot 私聊发送 `记住：周报用项目符号` 保存私有记忆，发送 `忘掉：周报用项目符号` 可按完整内容删除。也可以用记忆 ID 指定要删除的条目。Bot 设置支持编辑内容、标签、可见范围和常用偏好。群执行只接收该 Bot 被所有者标记为 `shared` 的条目。每次执行最多召回五条，其中至多两条常用偏好无需关键词匹配。内置 SQLite 记忆给检索器提供最多 100 条近期候选和最多 5 条更早的关键词匹配项。群聊候选在检索前按 Bot 和共享范围过滤。

`addMemory`、`updateMemory`、`deleteMemory` 和 `memoryHistory` 供 Bot 所有者管理条目。编辑和删除可携带 `expectedVersion`，避免旧界面修改或删除更新后的内容。多个进程共用自定义记忆存储时，适配器可实现 `deleteMemoryIfVersion`，在一次存储事务内核对版本并删除。`sourceRunId` 可关联该 Bot 的一条授权私聊记录。历史保留修改人、来源和时间。删除会清除记忆正文和标签，并立即停止召回。旧库迁移后的记忆默认为私有。

聊天插件的 Bot 设置可展开「修改记录」，查看版本、操作人、时间和来源。有来源任务的记录可通过「打开来源任务」回到原私聊，访问仍按基座权限校验。

暂停的任务恢复前会重新核对已经召回的记忆。原条目被删除、改写或失去可见权限时，任务以 `memory_context_unavailable` 中断，原运行和已交付的文件仍可查询。新任务按当前权限重新召回。

默认检索器按条目 ID 召回。自定义检索器可以增加 `retrieveIds(input, candidates)` 来选择同文条目中的具体一条，并继续提供 `retrieve` 以兼容原接口。仅返回正文的检索器遇到同文条目时，基座采用候选中的第一条。模型只接收去重的正文，基座保存选中的条目 ID 供续跑时核对。

Bot 所有者可启用 `propose_bot_memory`。Agent 在所有者的私聊中使用它提出一条私有记忆，待所有者对原内容作出确认后才保存。

## 会话上下文压缩

基座在执行前按当前 Bot 和会话选择已完成的私聊轮次，或按触发消息的顺序截取群历史。默认 `recent-turns` 保留预算内最近的完整内容。`HYPERBOT_CONTEXT_TOKEN_BUDGET` 默认是 `12000`，设为 `0` 可关闭历史注入。历史预算采用序列化内容的 UTF-8 字节数作为保守估算。当前指令、Bot 指令以及 Agent 正在处理的工具调用和结果由各自的执行流程提供。

自定义 `MemoryRetriever` 可同步或异步返回匹配结果。基座传入已按 Bot 与访问范围过滤的候选项，以及可用于取消的 `AbortSignal`。检索超时或失败时回退到关键词检索。自定义存储可以通过可选的 `recallCandidates` 端口扩充候选范围。模型调用前重新校验选中的记忆。恢复已暂停的任务时沿用原来的记忆选取，新检索器用于新任务。 检索器可以声明 `implementation: { id, version }`。扩展中的检索器默认沿用扩展 ID 和版本。有权管理任务的应用可以通过 `runContext(runId).memoryRecall` 查看当次使用的策略、回退来源和选中数量。该字段只包含检索元数据。

部署可向 `createApi` 注入带 ID 和版本的 `ContextCompressor`。`compact(history, tokenBudget, signal)` 可以返回近期原文的来源 ID，也可以用一段摘要引用若干旧来源。基座校验来源、顺序和预算。压缩策略抛错、超时或返回无效结果时，基座使用默认策略，并记录发生切换时的策略 ID。

任务发起人可用 `runContext(runId, attempt?)` 查看保留的来源、策略、预算和重建后的模型历史。快照随任务持久化。重启或切换策略后，旧快照仍按当时的选择从完整会话重建。

### Agent Core 活动窗口

默认的 Jiuwen PersistentAgent 执行路径支持私聊、直接任务和群聊中的纯文本回复、读取、写入审批、用户澄清和群 Bot 接力。窗口按运行隔离，工作进程通过限于当前执行租约的回环接口，将窗口、关键事件和模型用量写入基座 SQLite。回复已提交后，即使工作进程连接断开或基座重启，基座也能据此完成原任务。可以使用 `HYPERBOT_PERSISTENT_AGENT=0` 配置全部任务使用 ReActAgent。

工具请求暂停时，基座记录原工具定义、参数和待处理动作。Worker 或基座重启后，获准用户可以继续处理原来的审批或澄清。基座核验原检查点后再执行工具。已保存的工具结果用于续跑，结果未知的操作进入待核对状态。群聊检索范围受当前群和触发前保留的历史快照限制。接手 Bot 获得显式交接指令、摘要和授权文件。

纯文本模型通过窗口无障碍树和浏览器结构读取桌面，并在 PersistentAgent 中保存桌面任务的检查点。基座重启后会恢复暂停任务对该 Bot 电脑的占用，接管人可在原动作上重新申请控制权。启用截图的任务使用 Agent Core ReAct。`deepseek-v4-flash` 默认按纯文本模型启动，可用 `HYPERBOT_MODEL_ACCEPTS_IMAGES` 显式覆盖。

桌面任务会记录原后端的版本。使用同一版本重启时可以恢复持久检查点。切换后端版本时，仍在等待的桌面任务会以 `computer_backend_changed` 中断，已有文件和电脑 ID 可继续查看。Docker 后端启动时解析镜像 ID，服务端扩展可通过模块版本或 `checkpointRevision()` 声明执行环境变化。升级前已进入桌面流程、但缺少后端版本记录的旧检查点会安全中断。

## 创建自动化规则

SDK 可用 `createAutomation(source, spec)` 创建规则，对应 `POST /v1/automations` 的 `{ source, spec }`。来源可选 `schedule`、`webhook` 或 `composio`。返回值与各来源的专用创建接口一致，Webhook 创建时返回该规则的接收密钥。可通过 `automation-create` 能力查询统一入口，并用各来源的能力标识核对当前部署支持的规则类型。

在提供 `automation-destination-options` 能力的基座上，用 `automationDestinations(botId)` 获取当前应用可访问的私聊、执行 Bot 所在的群和接力策略允许的接手 Bot。基座在创建和触发规则时重新校验目标。

## 接入外部 Webhook

应用用 `createWebhook` 固定 Bot、任务指令和允许注入的顶层 JSON 字段。用 `conversationId` 把结果送回该 Bot 的指定私聊，或用 `groupId` 投递到群。指定群时还可配置一位同群接手 Bot。创建和轮换时返回该规则的独立密钥。接收地址是 `POST /v1/hooks/{id}`。对外接入时仅将接收路径通过 HTTPS 转发到基座。

支持 `webhook-creation-idempotency` 的基座可用 `createWebhook(spec, key)` 或 `createAutomation("webhook", spec, key)` 重试创建。HTTP 请求使用 `Idempotency-Key`。同一用户和应用使用同一键重试相同配置时，返回 `200`、原规则和 `replayed: true`。密钥只在首次创建的 `201` 回执中返回。首次回执丢失时，可在原规则上轮换密钥。同一键用于不同配置时返回 `409`。

支持 `webhook-rotation-idempotency` 的基座可用 `rotateWebhookSecret(id, { idempotencyKey, replacement })` 重试轮换。客户端用密码学安全的随机数生成 32 字节，并将其编码成由 64 个小写十六进制字符组成的字符串作为 `replacement`。在确认成功前保留同一组参数。HTTP 请求通过 `Idempotency-Key` 发送键，通过 JSON 请求体发送 `replacement`。同一请求重投时，服务端确认该凭据仍然有效。如果它已被后续轮换替代，服务端返回 `409`。Bearer 令牌和轮换回执均只保存摘要。

调用方发送 `application/json` 和 `X-Hyperbot-Event-Id`。重试沿用同一个事件 ID。查询 `/v1/capabilities` 时，`webhook-bearer` 表示当前部署支持 Bearer 模式。

- `authentication: "bearer"` 规则使用 `Authorization: Bearer <secret>`。基座只保存令牌的 SHA-256 摘要。支持该模式时，聊天插件默认用 Bearer 创建规则。
- `authentication: "hmac-sha256"` 规则使用下面两个签名请求头。SDK 省略 `authentication` 时沿用 HMAC。数据库升级后既有签名规则继续使用原密钥。

| 请求头 | 值 |
| --- | --- |
| `X-Hyperbot-Timestamp` | Unix 秒，服务端接受五分钟偏差 |
| `X-Hyperbot-Signature` | `v1=` 加 HMAC-SHA256 小写十六进制，签名输入为 `时间戳 + 换行 + 事件 ID + 换行 + 原始请求体字节`。使用发放密钥的原字符串作为 HMAC 密钥 |

首次接收返回 `202` 和 `runId`。通过规则鉴权后，重投同一事件的相同原始负载返回 `200` 和原任务 ID。相同 ID 对应不同负载时返回 `409`。`rotateWebhookSecret` 签发新密钥，`disableWebhook` 停止接收后续事件。规则拥有者可用 `webhookHistory` 查询最近 100 条有权访问的接收记录，包括事件 ID、接收时间、任务 ID 和当前状态。停用或轮换密钥后仍可查询已接收记录。

自定义 `WebhookIngress` 可用 `verifyBearer` 接入该模式，输入包含令牌摘要、原始请求体、事件 ID 和 Authorization 请求头。仅实现签名验证的扩展继续处理签名规则。 验证器可同步或异步返回结果。基座传入可取消的 `AbortSignal`，并在验证成功后重新检查规则、凭据与投递权限。 通用 Webhook 与 Composio 共用验签时限和取消处理，去重以原始请求体为准。 Composio 触发器若在验签期间重新绑定，尚未接收的事件不会投到新的会话。已接收事件仍沿用原任务 ID。

## 创建定时任务

支持 `schedule-creation-idempotency` 的基座可在 `createSchedule(spec, key)` 或 `createAutomation("schedule", spec, key)` 中接收同一个创建键。HTTP 客户端通过 `Idempotency-Key` 请求头传入。相同用户和应用重试同一配置会得到原日程和当前状态，包含已错过的一次性日程。同一键对应不同配置时返回 `409`。

定时、Webhook 和 Composio 规则共享同一套投递选项。选择私聊时，规则所有者必须同时拥有执行 Bot 和该私聊。任务进入该会话的队列，复用获准的历史上下文，并通过会话 SSE 回传状态。聊天插件会标明触发来源和规则名称。应用可从 `/v1/capabilities` 查询 `automation-private-destination`。省略投递目标时，结果保存在任务详情中。

应用用 `createSchedule` 传入 `startAtLocal`、`timeZone` 和 `cadence`。例如 `2026-11-30T09:00`、`Asia/Shanghai` 和 `weekdays` 表示从指定日期开始每个工作日九点运行。工作日指周一至周五。日程可选群及接手 Bot。`nextRunAt` 是 UTC 时间，便于应用按用户时区显示。

`setScheduleEnabled` 暂停或恢复自动触发。主动使用 `runScheduleNow` 可立即入队，用幂等键处理重复请求。`scheduleHistory` 可查询已入队、错过、忙碌或授权撤销，以及有权查看的任务的当前执行状态。服务会跳过离线或暂停期间错过的周期，并保留最近的错过记录。启动后到期的周期照常调度。同一次调度检查发现多个到期周期时，只尝试最新的一个，较早的周期记为错过。运行历史最多显示最近 100 条。同一日程已有未结束运行时跳过下一次自动触发。夏令时重叠采用较早时刻，缺失时间使用跳变后的首个有效时刻。

聊天插件的「自动化」支持给目标群选择接手 Bot、订阅已授权的 Composio 应用事件、轮换 Webhook 密钥，并通过运行记录打开对应任务。收到 Webhook 创建或轮换回执后，面板会立即显示凭据。规则列表暂时无法刷新时，可以单独重试列表查询。关闭面板会清除凭据显示。自动化面板显示最近可见的运行结果或调度状态。私聊投递目标以首条手动消息和会话标识显示，可从规则直接打开原私聊。 SDK 可用 `listConversations(botId, { includePreview: true })` 获取同一消息摘要。SDK 的三个规则列表方法可传入 `{ includeLatest: true }` 获取同一摘要。定时、Webhook 和 Composio 的运行记录可以逐批展开，重试后保留已展开的范围。接入其他应用时可用 `connectorTriggerHistory` 查询 Composio 规则最近 100 条有权访问的接收记录。

Composio 重投通过签名和当前订阅授权校验后，相同事件 ID 和原始请求体会返回首次接受的任务。更新字段映射只影响新事件。相同事件 ID 对应不同请求体时返回 `409`。

聊天插件中，「立即运行」的回执丢失后，可在同一标签页再次点击以取回同一次运行。已收到回执但运行记录暂时不可用时，仍可打开本次任务。

定时、Webhook 或 Composio 任务失败后，运行记录会按权限和执行情况显示「重试任务」。SDK 使用 `retryAutomation(runId, idempotencyKey)`。重试沿用原任务、会话和已接收的输入，增加一次执行尝试并排在已入队任务之后。常规执行失败后，清理期间也可排队，执行器会等旧租约释放再领取。原事件重投仍返回同一个任务 ID。任务时间线保留先前失败原因。已经启动的接力通过接手任务恢复，已生成的结果通过投递回执恢复。已执行的写入、桌面操作和结果未知的工具调用会阻止任务重试。

定时、Webhook 和 Composio 的历史以及最近结果通过 `replyDeliveryStatus` 报告群聊回复的投递状态。Bot 执行完成后，回复仍可能待投递。聊天插件将这类任务标为「回复待投递」。发起者可以在原任务卡查看已保存的回复并重试投递。应用可用 `groupChat(groupId, before, { includePendingDeliveries: true })` 在群聊分页里取得当前发起者的待投递回执。

群任务发起者可通过 `groupEvents(groupId, cursor, signal, { includeDeliveries: true })` 订阅回复与文件投递变化，并从保存的事件游标续接。已发布的消息和文件仍会通过普通群事件送达成员。

开放 API 的接力和自动化重试都接受可选的 `expectedAttempt`，SDK 将它作为第三个参数传入。用任务快照的 `attempt` 或自动化历史中可重试条目的 `runAttempt`，将请求绑定到当前看到的失败。任务已经进入更新的尝试时，重复请求返回任务的当前状态。刷新后看到下一次失败，才可用新的尝试号再次执行。

## 工具与待处理动作

`listBotTools` 返回当前可用工具及启用状态。Bot 所有者用 `setBotTool` 启用 `get_utc_time`、`ask_user` 或 `save_text_artifact`。服务端插件实现 `ToolProvider`，提交带版本的工具说明、JSON Schema 和操作类型。工具授权在调用及审批后执行时重新检查。停用工具会关闭该 Bot 对应的待办，并终止正在等待或执行该工具的任务。重新启用后，旧审批仍保持关闭。已经发出且未确认的写操作会保留为 `tool_outcome_unknown`。

应用通过 `action.required` 事件发现待处理动作。任务发起人用 `listActions` 查看问题或待执行参数，用 `resolveAction` 提交 `approve`、`deny` 或 `answer`。相同的重复响应返回原处理结果。Python Worker 使用 Agent Core 的原生工具中断和继续接口。等待有时限。重启导致继续状态不可用时，任务标记为中断，已记录的工具结果保留，执行结果未知的写操作进入待核对状态。

应用级待办通过 `actionInbox()` 读取快照，再用 `actionEvents(eventCursor, signal)` 订阅该真人账号获准处理的全部任务。新请求、处理和关闭事件可按游标重放。事件只含运行和动作引用，详情由待办接口按当前权限返回。聊天插件在其他会话或独立任务出现待办时更新侧栏，也会在其他获准应用处理后清除已关闭项。 群聊待办通过 `groupRunContext(groupId, runId)` 定位发起任务的原消息，并在同一群聊里处理，即使原消息已经超出最近一页。

任务发起人可用 `cancelRun` 取消排队、运行和等待中的任务。取消会传递给 Worker，并关闭接力链中未完成的子任务及待处理动作。如果工具已开始外部写入或电脑操作，且结果未确认，任务会显示为中断，错误为 `tool_outcome_unknown`。可先核对目标系统或电脑上的实际结果。

界面可用 `cancelRun(runId, run.attempt ?? 0)` 指定用户所见的执行轮次。HTTP 客户端在请求体填写 `expectedAttempt`。轮次变化后，基座返回 `409 run_attempt_changed`，当前任务继续执行。聊天插件与工作台会刷新任务状态。

应用用 `listArtifacts` 和 `downloadArtifact` 获取任务文件。群任务的产物默认向任务发起人开放，`publishArtifact` 将指定版本共享给当前群成员。产物字节保存在 SQLite 同级的 `artifacts` 目录，备份时一并保留该目录。

群聊回复和文件发布各有独立投递回执。默认组件在同一 SQLite 事务内保存群消息、发布状态和事件。投递失败时仍可读取已经生成的任务结果，待发布文件保留原权限。任务发起人可在原群重试回复，在工作台重试回复或文件，也可以用 SDK 的 `listResultDeliveries` 和 `retryResultDelivery` 查询和重投。重试复用原任务与投递 ID，只在成功时生成群消息。已完成的投递返回已有回执。

新产物保存时登记 SHA-256。预览、下载、Bot 引用、复制到电脑、发布、重投和备份都会复核文件字节。已有产物若没有校验值，继续验证登记的字节数。内容缺失或不匹配时，发布和重投返回 `artifact_content_unavailable`，已有待发布回执会保留。恢复内容后可重试原投递。

嵌入式部署可在创建 `Store` 时传入带 ID 和版本的 `ResultPublisher`。该端口通过事务内的群消息写入回调完成本地投递。基座记录每次尝试使用的组件及版本，替换组件后可继续处理原投递记录。

## Bot 电脑与人工接管

在 Linux 主机上配置 Rootless Docker 和 cgroup v2 的资源控制，再构建桌面镜像。单进程部署可给 API 进程设置 `HYPERBOT_DESKTOP_IMAGE`。可通过 `HYPERBOT_DOCKER_COMMAND` 指定 Docker 客户端路径。仅使用文本或 Composio 的部署可以省略桌面配置。[Docker Rootless 配置](https://docs.docker.com/engine/security/rootless/)

```sh
docker build -t hyperbot-desktop:local apps/computer-image
HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local pnpm start
```

桌面镜像在构建时固定 openJiuwen Computer Use 源码版本，在 Debian 13 的 X11 和 AT-SPI 会话中读取截图与辅助功能树。已有电脑升级镜像时，先备份并休眠电脑，再用新镜像重建桌面容器并复用原命名卷。下一次唤醒会使用同一个电脑 ID 和浏览器档案。[openJiuwen Computer Use](https://github.com/openJiuwen-ai/computer-use/tree/550e7d6801d1665bea81f0236ca18282d5f3169d)

### 独立桌面进程

用 `pnpm desktop` 单独运行桌面进程。先给桌面进程和基座配置相同的 `HYPERBOT_DESKTOP_SOCKET` 和 `HYPERBOT_DESKTOP_TOKEN`。Socket 使用绝对路径，父目录归运行账号所有且仅该账号可访问。桌面凭据与 API 和 Worker 的凭据各自独立。

```sh
export HYPERBOT_DESKTOP_SOCKET="$XDG_RUNTIME_DIR/hyperbot/desktop.sock"
export HYPERBOT_DESKTOP_TOKEN="${HYPERBOT_DESKTOP_TOKEN:?Set the desktop host credential}"
HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local pnpm desktop
```

在基座进程的环境里配置同一个 socket 和已生成的桌面凭据后运行 `pnpm start`。两个进程默认各使用 `HYPERBOT_DESKTOP_LIMIT=2`，调整时给它们配置相同的上限。桌面进程持有 Docker 接入，基座负责 Bot、运行和人工接管的授权校验。桌面进程重启后，基座重新发现仍在运行的容器，原电脑 ID、页面和登录态继续可用。断线期间的接管租约失效，真人可重新接管。 重新接管后，旧连接上迟到的画面或错误不会影响新连接。Agent 的输入结果未知时，基座把该工具调用标记为待核对。

每个 Bot 的 Linux 桌面拥有独立的用户目录卷和容器网络，Chromium 配置、登录状态和下载文件保存在该卷。Bot 首次使用桌面时启动容器，也可由用户手动唤醒。休眠释放运行资源。默认空闲十分钟休眠，最多同时运行两台电脑，用 `HYPERBOT_DESKTOP_IDLE_MS` 和 `HYPERBOT_DESKTOP_LIMIT` 配置。只读预览采用同一空闲计时，执行任务或持有接管租约的电脑继续运行。故障桌面也会在空闲后回收，休眠失败会在下一次维护检查时重试。备份桌面时保留对应的命名卷与 SQLite 内的电脑 ID。换用其他桌面实现时可通过 `ComputerBackend` 接入。

桌面后端在准备阶段短暂失联时，任务进入等待电脑状态，保留尚未发出的工具调用。重连后会核对原电脑和后端版本，再继续操作。已经发出但结果未知的操作需要核对实际结果。

所有者可用 `botComputer`、`wakeComputer`、`computerFrame` 和 `sleepComputer` 实现电脑面板。画面接口返回当前 PNG。应用通过自己的服务端调用 SDK，并将按需刷新的画面提供给当前用户。启用 `computer_view`、`computer_input` 和 `computer_request_takeover` 后，Agent Core 可读取截图、使用鼠标键盘和提出接管请求。自动读图需要配置接收图像和工具调用的模型。

参考应用从待处理卡进入电脑面板时，控制权绑定原任务。Bot 所有者可以从其他入口预览同一台电脑，并可回到原任务继续操作或归还。在另一标签页重新接管同一动作时，旧标签页会退出操作状态。

桌面画面中断时，电脑面板暂停鼠标、键盘和文本输入。连接恢复后，面板收到当前接管的画面才恢复输入。截图暂时失败时，只要桌面宿主仍可访问且剪贴板清理成功，用户就可以归还电脑。基座会继续原任务，并提示 Bot 可以重新读取当前窗口。从接管请求打开的桌面在归还成功后自动关闭，应用回到原任务。

为 Bot 启用 `computer_read_window` 后，可把前台应用的辅助功能树作为文本读入 Agent Core。浏览器优先返回网页内容。用 `application` 可指定一个正在运行的应用。窗口控件和网页文本的可读范围取决于应用提供的辅助功能数据。给纯文本模型配置 `HYPERBOT_MODEL_ACCEPTS_IMAGES=0`，Worker 会省略截图工具和接管回执里的图像。真人仍可从电脑面板查看画面。

桌面镜像在各 Bot 容器内用 Playwright 启动可见的 Chromium，并沿用该 Bot 的浏览器档案。启用 `computer_browser_read` 可列出标签页和读取页面结构。启用 `computer_browser_input` 可打开网页、按控件名称点击、按表单标签填写。点击或填写前须提供标签页 ID 和观察到的 URL，页面跳转后可重新读取。浏览器控制走容器内 Unix socket 和 Chromium 调试管道。人工接管和 Bot 恢复沿用同一浏览器。其他桌面后端可通过可选的 `ComputerBackend.browser` 提供对应实现。 [Playwright 定位器](https://playwright.dev/python/docs/locators)

在支持文件传输的桌面上，可为 Bot 启用 `computer_export_file` 和 `computer_stage_artifact`。前者在审批后将 `Downloads` 或 `Exports` 中的完成文件复制为私有产物，后者在审批后将本任务获准引用的文件复制为 Bot 电脑内的只读临时副本。每份文件上限为 8 MiB。群发布和下载沿用产物授权，二进制文件可原样下载。桌面休眠后，已保存的产物仍可访问，临时副本可以从任务附件重新复制。

如果活跃桌面名额已满，或目标电脑正被接管，Agent 的桌面调用会进入 `waiting_computer`。等待期间释放任务执行槽，保留原调用及获准的参数。名额恢复后，基座重新核对权限，再在该 Bot 的电脑执行。取消等待中的任务会关闭原调用。

收到 `action.required` 后，应用可以用 `takeOverComputer(botId, { actionId })` 取得五分钟输入租约。租约有效时，Bot 会暂停该任务，用户可以用 `sendComputerInput` 操作桌面。归还电脑时，基座清理剪贴板并继续原任务。支持图像的模型会收到当前截图，纯文本模型可以重新读取窗口。租约与电脑、授权用户和应用绑定，取消任务会撤销关联租约。任务截图只保留在执行内存中。 [OpenMausBot Computers](https://docs.openmausbot.com/docs/computers)

从任务详情发起接管时，应用可传 `takeOverComputer(botId, { runId, expectedAttempt })`，其中轮次取自该任务当前的 `attempt`，首次执行为 `0`。基座在唤醒电脑期间重新核对轮次，并在任务重试后拒绝旧租约的输入和归还请求。

委派操作者通过 `computerFrame(botId, signal, runId, lease.token)` 读取该任务的画面。直接调用 HTTP 时，在 `X-Hyperbot-Computer-Lease` 请求头中传当前租约，并指定 `runId`。所有者预览 Bot 电脑时仍可直接读取画面。

SDK 的 `sendComputerInput` 接受可选的 `AbortSignal`。参考应用在退出登录或输入请求断开时取消对应请求。输入执行期间，基座持续检查租约。本地 Docker 后端会等已发出的容器命令结束，再释放输入控制权。

## 接入 Composio

实例管理员在启动配置中填入 Composio 项目密钥、Hyperbot 公开地址和受信任的工具策略。GitHub 示例只开放仓库读取、创建 Issue 和提交事件，授权配置 ID 取自 Composio 项目。公开地址将 `/v1/connections/callback` 转到基座。

```sh
HYPERBOT_PUBLIC_URL=https://hyperbot.example.com
HYPERBOT_COMPOSIO_TOOLKITS='{"github":{"authConfigId":"ac_example","tools":{"GITHUB_GET_A_REPOSITORY":"read","GITHUB_CREATE_AN_ISSUE":"write"},"triggers":["GITHUB_COMMIT_EVENT"]}}'
```

用户通过 `connectToolkit("github")` 打开 Connect Link，然后在 `listConnections` 查看已绑定的连接。应用可以用 `connectionLinkStatus(link.id)` 核对本次授权是否完成，并取得对应的本地账号 ID。状态查询限于发起授权的用户和应用。聊天插件在回调完成前会保留当前面板上的授权链接。基座核对回调状态、原连接 ID、归属用户、授权配置和连接状态。应用用 `grantConnection` 把连接下的指定工具授予 Bot，可用 `fixedArguments` 锁定如 `owner`、`repo` 的目标参数。群授权由群主配置，可供本群成员发起读取。账号所有者发起的写操作需要本人审批。撤销授权会使等待中的旧工具请求失效。

持久任务记录首次执行时提供给 Bot 的连接授权。收到澄清答复、审批结果或重启后，只有当初提供且仍有效的授权可用于同一次执行。升级前的任务可继续使用已留下调用记录的授权。

撤销工具授权时，基座立即关闭依赖该授权的待确认调用。撤销整个连接时，也会结束由该连接触发的未完成任务。本地撤销立即生效。Composio 暂时无法确认远端撤销时，聊天插件会保留「重试远端撤销」入口，SDK 可用 `listConnections` 查看 `remoteRevocation`，并用同一个账号 ID 调用 `revokeConnection` 补做远端撤销。基座会保存确认回执。已经发出但未收到回执的操作标为 `tool_outcome_unknown`，原事件和结果记录仍可查询。

应用使用 `createConnectorTrigger` 创建绑定账号和仓库的提交事件。管理员在 Composio 项目中注册 `/v1/hooks/composio`，将签名密钥填为 `HYPERBOT_COMPOSIO_WEBHOOK_SECRET`。基座用官方 SDK 对原始请求体验签，并按触发器、账号及事件 ID 校验和去重。`payloadFields` 决定哪些事件字段进入任务。规则可绑定同一 Bot 的私聊，或绑定群聊并指定接手 Bot。停用规则后，基座立即停止接收该规则的事件。若 Composio 尚未确认，自动化面板会保留重试入口，SDK 可从 `listConnectorTriggers` 读取 `remoteDisable`，并用原规则 ID 调用 `disableConnectorTrigger` 补做停用。同一账号有订阅变更进行时，新的订阅变更可在请求完成后重试。 [Composio 账号授权](https://docs.composio.dev/docs/auth-configuration/connected-accounts) · [Composio 事件接收](https://docs.composio.dev/docs/setting-up-triggers/subscribing-to-events)

支持 `connector-trigger-creation-idempotency` 的基座可接收 `createConnectorTrigger(spec, key)` 或 `createAutomation("composio", spec, key)` 的创建键。HTTP 客户端使用 `Idempotency-Key`。已保存的订阅在重试时返回原规则。若内置 Composio 传输没收到远端回执，重试会固定到同一个账号、触发类型和配置，使用 Composio 的幂等更新。自定义传输的结果未知时需要先查证。规则重新绑定或相同远端配置已由新请求保存后，过期的创建键返回 `connector_trigger_creation_superseded`。 [Composio 触发器更新接口](https://docs.composio.dev/reference/api-reference/triggers/postTriggerInstancesBySlugUpsert)

运行 `pnpm test:composio`，用已授权的 Composio 账号从 Hyperbot 群聊经 Agent Core 读取测试仓库。验收通过回调确认账号状态，并核对固定仓库参数、独立应用的权限和本地授权撤销。测试使用本地确定性模型。除项目密钥外，提供 `HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID`、`HYPERBOT_COMPOSIO_LIVE_USER_ID`、`HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID` 和 `HYPERBOT_COMPOSIO_LIVE_REPO`，仓库格式为 `owner/repo`。GitHub Actions 可在 `main` 手动触发此只读验收。

## 代码入口

| 路径 | 内容 |
| --- | --- |
| `packages/contracts` | 公开 DTO、运行状态和跨进程约定 |
| `packages/core` | 执行、历史压缩和记忆端口及默认策略 |
| `packages/sdk` | API 客户端及 SSE 游标 |
| `apps/server` | API、SQLite、任务队列和 Worker 适配 |
| `apps/chat` | 可选的独立聊天参考插件 |
| `examples/task-app` | 可选的独立任务工作台 |
| `apps/computer-image` | Linux 桌面镜像及输入控制 |
| `workers/agent` | Python 请求校验和 Jiuwen 执行器 |
| `examples/task-app.mjs` | 只通过 SDK 调用的任务示例 |

## 验证与开发顺序

```sh
pnpm build
pnpm test
```

测试启动真实服务和 Python Worker，用本地模型端点验证执行、重投、群成员身份、双 Bot 接力、私有上下文隔离和 SSE 回放。迁移与恢复测试覆盖旧数据、启动中的接力及应用权限撤销。可用 `HYPERBOT_TEST_PYTHON` 选择测试解释器。GitHub Actions 配置在每个 PR 和提交到 `main` 时运行同样的检查。

恢复测试还覆盖 Worker 进程崩溃和同端口重启、领取与接收之间的进程切换、已接受的模型请求超时，以及旧审批失效。

Worker v1 的 HTTP 请求、响应、NDJSON 帧和宿主回调使用 `packages/contracts/worker-protocol-v1.json` 校验。常规 PR 检查用同一份样本验证 TypeScript 与 Python，并检查契约是否与 Worker 模型同步。修改 Worker 协议模型后，用以下命令重新生成契约。

```sh
.venv/bin/python workers/agent/worker_protocol.py > packages/contracts/worker-protocol-v1.json
```


```sh
docker build -t hyperbot-desktop:test apps/computer-image
pnpm test:desktops
```

桌面测试在两台真实 Linux 容器上检查截图、鼠标键盘、容器网络、文件以及浏览器会话在休眠后恢复。晨报验收使用真实 Agent Core Worker、本地模型端点和 Composio 传输替身。Composio 签名由官方 SDK 校验。两名真人、两名 Bot 在同一群中完成签名触发、Chromium 下载、受限附件交接、浏览器登录挑战、人工交还和按 Bot 记忆生成 Markdown。另一位群成员从保存的 SSE 游标回放，确认回复只发布一次，随后下载并引用明确版本的附件。测试两次重投原事件，并用工作日日程和通用 Webhook 验证同一链路。GitHub Actions 保留测试结果、性能报告及 `test-results/diagnostics` 下的桌面诊断。诊断在测试失败时也会写入，包含最后到达的阶段和已提交的运行事件。

```sh
pnpm --filter @hyperbot/chat exec playwright install chromium
pnpm build:chat
pnpm test:chat
```

聊天浏览器测试使用真实 Agent Core Worker 和确定性模型端点，覆盖创建 Bot 后聊天、断线恢复、群成员及接力、审批、文件共享和电脑接管。在 `test-results/chat` 保存桌面与窄屏截图及 Playwright trace。可用 `HYPERBOT_BROWSER_PATH` 选择本机浏览器。CI 运行同一套测试并保留证据。

```sh
pnpm build:task
pnpm test:task
```

工作台浏览器测试同时启动工作台和聊天插件，用独立凭据在两个应用处理同一个 Agent Core 任务，验证会话关联、待办、下载及取消。测试截图和 trace 保存到 `test-results/task`。

### 华为云真实模型测试

通过环境变量或仓库根目录的 `.env` 配置 `HYPERBOT_MODEL_KEY`、已开通的 `HYPERBOT_MODEL` 和 `HYPERBOT_MODEL_URL`。贵阳和香港使用各自控制台列出的 OpenAI 兼容基地址。`.env` 在 Git 忽略列表中。[华为云 MaaS OpenAI 兼容接口](https://support.huaweicloud.com/model-call-maas/model-call-021.html)

使用贵阳一的 DeepSeek-V4.1-Flash-1017 时，将模型 ID 设为 `deepseek-v4.1-flash-1017`，基地址设为 `https://api.modelarts-maas.com/openai/v1`。该版本支持图片输入，如需通过截图操作电脑，可将 `HYPERBOT_MODEL_ACCEPTS_IMAGES` 设为 `1`。[华为云 MaaS 对话接口](https://support.huaweicloud.com/model-call-maas/model-call-021.html)

贵阳一的 MaaS 预置版 `deepseek-v4-flash` 已下线。需要调用这个确切版本时，可使用已部署的 ModelArts 在线服务，将 `HYPERBOT_MODEL` 设为 `deepseek-v4-flash`，`HYPERBOT_MODEL_URL` 设为控制台的公网调用 URL 加 `/v1`，并使用绑定到该服务的 API Key。[MaaS 下线公告](https://support.huaweicloud.com/bulletin-maas/bulletin-maas-0002.html) [ModelArts 部署与调用指南](https://support.huaweicloud.com/qs-modelarts/modelarts_ds4_001.html)

```sh
pnpm build
pnpm test:modelarts
```

真实测试单独启动基座和 Worker，用同一个个人 Bot 校验流式回复、澄清与续跑、记忆召回、当前指令优先、文件审批和外部事件的数据边界。测试也从终端命令发送消息，并在进程重启后确认 Bot、私聊和记忆仍可使用。GitHub Actions 可在 `main` 手动触发同一测试。为 `modelarts` 环境配置模型 ID 和地址变量，以及同名 API Key secret。

### 真实依赖的群聊发布验收

可信集成与发布门禁会执行 `live-group.yml`。在 GitHub Actions 的 `live-acceptance` 环境配置 `HYPERBOT_MODEL_KEY`、`HYPERBOT_COMPOSIO_API_KEY` 和 `HYPERBOT_GITHUB_ACCEPTANCE_TOKEN` 三个 secret，以及下列变量。GitHub 凭据仅需专用测试仓库的 `Contents: write` 权限。

| 变量 | 值 |
| --- | --- |
| `HYPERBOT_MODEL` 和 `HYPERBOT_MODEL_URL` | 支持工具调用的华为云模型 ID 和 OpenAI 兼容基地址。使用 `deepseek-v4-flash` 时需配置已部署服务的地址。 |
| `HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID`、`HYPERBOT_COMPOSIO_LIVE_USER_ID` 和 `HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID` | 专用 GitHub 测试连接的账号、用户和授权配置。 |
| `HYPERBOT_COMPOSIO_LIVE_REPO` 和 `HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID` | `owner/repo` 格式的测试仓库与覆盖该仓库的已启用 `GITHUB_COMMIT_EVENT` 触发器 ID。 |

作业在构建桌面镜像之前检查配置、启用的 Composio 触发器和 GitHub 测试仓库。加载上述配置后，可运行 `node tests/live/check-group-setup.mjs` 执行同样的只读预检。正式验收连接 Composio 的实时订阅，在独立测试仓库默认分支写入 `hyperbot-acceptance-event.txt`，每次运行留下一个测试提交。只有匹配此提交消息、SHA、触发器、账号和主体的实际事件才能启动验收。测试进程把收到的事件转换成 V3 信封并本地签名，投到 Hyperbot 的正式接收端，随后验证同一事件重复送达只产生一次执行。部署环境的公网回调可单独使用 Composio 的出站订阅验证。 [Composio 事件接收](https://docs.composio.dev/docs/setting-up-triggers/subscribing-to-events) [GitHub Contents API](https://docs.github.com/en/rest/repos/contents)

两台独立的 Bot 电脑处理仓库读取、下载、接力、网页登录接管和 Markdown 晨报投递。模型请求原样转发给华为云。作业最后从工作日日程和通用 Webhook 重跑流程。

本地已准备好 Docker 桌面镜像与凭据时，可运行同一测试。报告保留模型调用计数、运行 ID 和耗时。

```sh
HYPERBOT_LIVE_GROUP_ACCEPTANCE=1 node --test --test-name-pattern='^Huawei Cloud and Composio' tests/live/desktops.test.mjs
```

只有华为云凭据时，可以用本地签名的测试事件和两台独立 Linux 桌面预演晨报流程。预演调用真实模型，验证接管、产物、接力、工作日日程和通用 Webhook。性能报告保存到 `test-results/performance/model-group.json`，诊断记录保存到 `test-results/diagnostics/model-group.json`。真实 Composio 发布门禁使用独立的 `live-group.json` 报告。

```sh
HYPERBOT_LIVE_GROUP_MODEL=1 node --test --test-name-pattern='^Huawei Cloud and a signed fixture event' tests/live/desktops.test.mjs
```

要在同一条晨报链里使用真实华为云、真实 Composio 仓库读取和两台 Linux 桌面，同时保留签名测试事件作为入口，可启用只读联测。该模式使用已授权的 Composio 测试账号，GitHub 测试仓库只读，Composio 订阅在本地模拟。其报告独立保存在 `test-results/performance/model-connector-read-group.json` 和 `test-results/diagnostics/model-connector-read-group.json`。

```sh
HYPERBOT_LIVE_GROUP_ACCEPTANCE=0 HYPERBOT_LIVE_GROUP_CONNECTOR_READ=1 \
  node --env-file=.env.composio --test --test-name-pattern='^Huawei Cloud and read-only Composio' tests/live/desktops.test.mjs
```

### 性能基线

```sh
pnpm build
pnpm test:performance
```

无界面性能测试启动实际 Node.js 基座和 Python PersistentAgent Worker，使用临时 SQLite 和本地确定性模型端点。报告记录进程冷启动、预热后的空闲 RSS 和 CPU、排队至运行、事件落库至 SDK 收到、首段模型输出到达 SDK、断线后的回放，以及两个 Bot 并发完成的耗时。测试等待 SDK 收到首段输出后才允许模型完成，并验证重连只补齐后续片段。稳态包含 20 个样本，并发包含 5 组双任务。CI 固定使用 Ubuntu 24.04。提交至队列回执 p95 限制为 300 毫秒，提交至 SDK 看到运行状态 p95 限制为 1 秒。

无界面报告保存在 `test-results/performance/headless.json`。浏览器回归单独记录事件落库至澄清卡可见、重新联网至结果可见。真实 Linux 桌面测试单独记录创建至首帧、休眠和带档案恢复。真实华为云测试单独记录首段输出和完成耗时。各报告随对应 CI 作业上传。

### CI 和候选发布验证

- `ci.yml` 在 PR 和 `main` 提交上运行基座、参考应用和 Linux 桌面检查。三项全部通过后，`Hyperbot required checks` 才会成功。仓库保护规则可将此检查设为合并必过项。
- `integration.yml` 在默认分支每日 18:25 UTC 运行，也可在 `main` 手动触发。真实 MaaS、经 Agent Core 读取真实 Composio 测试仓库和双桌面检查均需通过。为 `modelarts` 和 `composio` 环境配置测试凭据及对应变量。缺少凭据或检查被跳过时，集成汇总会标明结果并拦住候选。
- `release.yml` 在 `main` 上以同一个提交运行 CI 和真实集成。门禁将候选压缩包解压到独立目录，从 `previous_sdk_sha` 指定的历史提交构建 SDK，再用它连接解包后的基座，验证 v1 SQLite 迁移、审批、SSE 重放及文件取回。门禁还会在独立项目中离线安装当前 SDK 和契约，验证安装后的客户端可以访问同一个基座。另一个独立项目使用 `@hyperbot/core` 编译工具和记忆检索扩展，装入解包后的基座并执行一次任务。通过后上传 `headless-candidate`、`typescript-sdk` 和 `typescript-server-extensions` 制品。
