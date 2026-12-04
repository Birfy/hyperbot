import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import ts from "typescript";

const root = new URL("../../", import.meta.url);
const declarations = await readFile(new URL("packages/sdk/dist/index.d.ts", root), "utf8");
const source = ts.createSourceFile("index.d.ts", declarations, ts.ScriptTarget.Latest, true);
const sections = new Map(Object.entries({
  constructor: "客户端和错误",
  currentWorkspace: "工作区、成员和应用凭据",
  connectorToolkits: "连接账号、工具授权与触发器",
  automationDestinations: "自动化、Webhook 和定时任务",
  listGroups: "群聊、成员与接力",
  listBots: "Bot 配置、模型和工具",
  botComputer: "专属 Computer 和接管",
  listActions: "审批和澄清",
  listArtifacts: "附件、制品和交付",
  createConversation: "会话与消息",
  getRun: "运行状态、上下文、用量和 steer",
  memoryCapture: "Bot 记忆",
  runEvents: "运行事件",
  submitHostExecution: "宿主管理的执行",
  groupEvents: "群和会话事件、等待完成",
}));
const groups = [];
for (const cls of source.statements.filter(ts.isClassDeclaration)) {
  if (cls.name.text === "HyperbotHttpError") continue;
  assert.equal(cls.name.text, "HyperbotClient");
  for (const member of cls.members) {
    if (!ts.isMethodDeclaration(member) && !ts.isConstructorDeclaration(member)) continue;
    if (member.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.PrivateKeyword)) continue;
    const name = member.name?.getText(source) ?? "constructor";
    if (sections.has(name) && groups.at(-1)?.name !== sections.get(name)) {
      groups.push({ name: sections.get(name), lines: [] });
    }
    groups.at(-1).lines.push(member.getText(source).replace(/\s+/g, " ").trim());
  }
}
const header = "# TypeScript SDK 方法索引\n\n签名来自发布包的类型声明，保留重载、可选参数和返回类型。`static` 方法通过类调用。返回对象及事件的字段见 [contracts](../packages/contracts/src/index.ts)，鉴权、错误和使用顺序见 [SDK 使用指南](sdk.zh-CN.md)。\n";
const contents = header + groups.map(({ name, lines }) => `\n## ${name}\n\n\`\`\`ts\n${lines.join("\n")}\n\`\`\`\n`).join("");
const dest = new URL("docs/sdk-reference.md", root);
if (process.argv.includes("--check")) {
  assert.equal(await readFile(dest, "utf8"), contents, "Run pnpm docs:sdk after building the SDK");
} else {
  await writeFile(dest, contents);
}
