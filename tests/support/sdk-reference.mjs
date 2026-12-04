import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import ts from "typescript";

const root = new URL("../../", import.meta.url);
const declarations = await readFile(new URL("packages/sdk/dist/index.d.ts", root), "utf8");
const source = ts.createSourceFile("index.d.ts", declarations, ts.ScriptTarget.Latest, true);
const sections = new Map(Object.entries({
  constructor: "Client construction",
  currentWorkspace: "Workspace, members and application credentials",
  connectorToolkits: "Connected accounts, tool grants and triggers",
  automationDestinations: "Automations, webhooks and schedules",
  listGroups: "Groups, members and handoff",
  listBots: "Bot configuration, models and tools",
  botComputer: "Bot computers and takeover",
  listActions: "Approvals and clarifications",
  listArtifacts: "Attachments, artifacts and delivery",
  createConversation: "Conversations and messages",
  getRun: "Run state, context, usage and steering",
  memoryCapture: "Bot memory",
  runEvents: "Run events",
  submitHostExecution: "Host-managed execution",
  groupEvents: "Group and conversation events and completion",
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
const header = "# TypeScript SDK method reference\n\nThese public signatures are generated from the built SDK declarations and preserve overloads, optional arguments and return types. Call static methods on the class. See the [SDK guide](sdk-guide.md) for authentication and usage, and the [contracts](../packages/contracts/src/index.ts) for returned objects and event fields.\n";
const contents = header + groups.map(({ name, lines }) => `\n## ${name}\n\n\`\`\`ts\n${lines.join("\n")}\n\`\`\`\n`).join("");
const dest = new URL("docs/sdk-reference.md", root);
if (process.argv.includes("--check")) {
  assert.equal(await readFile(dest, "utf8"), contents, "Run pnpm docs:sdk after building the SDK");
} else {
  await writeFile(dest, contents);
}
