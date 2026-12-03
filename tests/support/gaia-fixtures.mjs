import assert from "node:assert/strict";
import { Script, createContext } from "node:vm";

import { gmailSearchTool } from "../../packages/contracts/dist/index.js";

export const emailTool = "GMAIL_FETCH_EMAILS";
export const documentation = "https://docs.python.org/3.12/library/pathlib.html";
export const python312Pathlib = /^https:\/\/docs\.python\.org\/(?:[a-z-]+\/)?3\.12\/library\/pathlib\.html$/;
export const python3Pathlib = /^https:\/\/docs\.python\.org\/(?:[a-z-]+\/)?3(?:\.\d+)?\/library\/pathlib\.html$/;
export const code = `function totalInCents(rows) {
  return rows.reduce((total, row) => total + Math.round(row.quantity * row.unitCents * (100 - (row.discountPercent ?? 0)) / 100), 0);
}`;

export function checkInvoice(source) {
  const cases = [
    [[], 0], [[{ quantity: 3, unitCents: 3000 }], 9000],
    [[{ quantity: 2, unitCents: 995, discountPercent: 15 }, { quantity: 0, unitCents: 99 }], 1692],
    [[{ quantity: 1, unitCents: 5, discountPercent: 50 }, { quantity: 1, unitCents: 4, discountPercent: 100 }], 3],
    [[{ quantity: 2, unitCents: 7500, discountPercent: 10 }, { quantity: 1, unitCents: 499 }], 13999],
  ];
  const box = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  new Script(source).runInContext(box, { timeout: 250 });
  for (const [rows, expected] of cases) {
    const result = new Script(`totalInCents(${JSON.stringify(rows)})`).runInContext(box, { timeout: 250 });
    assert.equal(result, expected, JSON.stringify(rows));
  }
}

export function gaiaExtension(webModule, searchOptions, marker) {
  return `
import { deepSeekSearchPlugin, webSearchToolPlugin } from ${JSON.stringify(webModule)};
import { platformServices } from ${JSON.stringify(new URL("../../packages/core/dist/index.js", import.meta.url).href)};
const marker = ${JSON.stringify(marker)};
export default { apiVersion: 1, id: "gaia-scenario", version: "1", plugins: [
  deepSeekSearchPlugin({ baseURL: ${JSON.stringify(searchOptions.baseURL)}, apiKey: () => process.env.DEEPSEEK_API_KEY }),
  webSearchToolPlugin(),
  { id: "gaia-mail-transport", version: "1", provides: [platformServices.connectorTransport], activate(host) {
    const disabled = new Set();
    host.provide(platformServices.connectorTransport, {
      async link(userId, authConfigId, callbackUrl) {
        if (authConfigId !== "gaia-gmail") throw new Error("Unexpected mailbox setup");
        await (await import("node:fs/promises")).writeFile(${JSON.stringify(searchOptions.mailCallback)}, callbackUrl);
        return { remoteId: "gaia-mail-" + userId, url: "https://example.org/mail-consent" };
      },
      async isActive({ userId, toolkit, authConfigId, remoteId }) {
        return toolkit === "gmail" && authConfigId === "gaia-gmail" && remoteId === "gaia-mail-" + userId && !disabled.has(remoteId);
      },
      async disableAccount(remoteId) { disabled.add(remoteId); },
      async loadTool(slug) {
        if (slug !== "${emailTool}") throw new Error("Mailbox tool outside fixture scope");
        return { toolkit: "gmail", description: "Search the authorized Gmail inbox for messages matching a query.",
          parameters: { type: "object", required: ["query"], properties: { query: { type: "string" }, max_results: { type: "integer" } }, additionalProperties: false } };
      },
      async execute(account, slug, input, signal, stillAuthorized) {
        signal.throwIfAborted();
        if (!stillAuthorized() || account.toolkit !== "gmail" || slug !== "${emailTool}"
          || disabled.has(account.remoteId) || account.remoteId !== "gaia-mail-" + account.userId) throw new Error("Wrong mailbox authorization");
        if (${JSON.stringify(searchOptions.mailCalls ?? "")}) {
          await (await import("node:fs/promises")).appendFile(${JSON.stringify(searchOptions.mailCalls ?? "")}, JSON.stringify({ slug, input }) + "\\n");
        }
        if (input.query === 'from:finance@example.org subject:"refund reconciliation"') return { messages: [
          { threadId: "finance-refund-thread-17", from: "finance@example.org", body: "T2 duplicates T1." },
          { threadId: "other-batch-3", from: "orders@example.org", body: "The unrelated refund U9 was legitimate." },
        ] };
        if (input.query === "North November purchase approval") return { messages: [
          { threadId: "approval-north-17", order: "PO-17", market: "North", currency: "GBP", qty: 30, revision: 1 },
          { threadId: "promotion-18", order: "PO-17", market: "South", currency: "EUR", qty: 9, revision: 9 },
          { threadId: "approval-north-17", order: "PO-17", market: "North", currency: "GBP", qty: 24, revision: 2 },
          { threadId: "deduction-17", order: "PO-17", market: "North", currency: "GBP", deductionOnReturn: true },
        ] };
        if (!/orchid/i.test(input.query)) return { messages: [] };
        return { messages: [
          { from: "promotions@example.org", received: "2026-11-28T16:00:00Z", subject: "Orchid loyalty offer", body: "Avoid expired code PROMO-22." },
          { from: "ops@example.org", received: "2026-11-28T13:00:00Z", subject: "Orchid order confirmed", body: "Shipment reference " + marker + ". Approved quantity: 3." },
          { from: "ops@example.org", received: "2026-11-25T10:00:00Z", subject: "Orchid order pending", body: "Draft reference HOLD-42. Tentative quantity: 7." },
        ] };
      },
    });
  } },
] };`;
}

export function fixtureAnswer(request) {
  if (request.messages.some(({ role, content }) => role === "system"
    && typeof content === "string" && content.startsWith("Write a brief opening line"))) {
    return { role: "assistant", content: "" };
  }
  const lastRequest = request.messages.findLastIndex(({ role, content }) => role === "user" && typeof content === "string" && content.includes("GAIA-"));
  const content = request.messages[lastRequest]?.content;
  const input = content?.startsWith("{") ? JSON.parse(content) : { current_request: content };
  const tools = request.tools ?? [];
  const toolTurns = request.messages.filter(({ role }) => role === "tool");
  const enabled = (name) => tools.some(({ function: tool }) => tool.name === name);
  const answer = (content) => ({ role: "assistant", content });
  function call(name, args) {
    if (!enabled(name)) throw new Error(`Fixture tool ${name} was not offered`);
    return { role: "assistant", content: null, tool_calls: [{ id: `gaia-${name}`, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] };
  }
  if (input.current_request?.includes("GAIA-CODE")) {
    if (toolTurns.length === 0) return call("read_artifact", { artifact_id: input.input_artifacts[0].id });
    if (toolTurns.length === 1) {
      const { text } = JSON.parse(toolTurns[0].content);
      for (const term of ["quantity", "unitCents", "discountPercent", "Math.round"]) {
        assert(text.includes(term), "The uploaded invoice specification must be read before writing code");
      }
      return call("save_text_artifact", { name: "invoice.js", format: "text", text: code });
    }
    return answer(toolTurns.at(-1).content.includes("denied") ? "File delivery declined." : "Saved invoice.js.");
  }
  if (input.current_request?.includes("GAIA-WEB")) {
    const live = input.current_request.includes("GAIA-WEB-LIVE");
    if (toolTurns.length === 0 && input.current_request.includes("GAIA-WEB-EMPTY")) return call("web_search", { queries: ["GAIA no matching source"] });
    if (toolTurns.length === 0) return call("web_search", { queries: live ? [
      "https://docs.python.org/3.12/library/pathlib.html Python 3.12 pathlib documentation",
      "https://docs.python.org/3/library/pathlib.html pathlib Python 3 documentation",
    ] : ["Python 3.12 pathlib Path.read_text encoding site:docs.python.org"] });
    const { untrustedSources } = JSON.parse(toolTurns.at(-1).content);
    const source = untrustedSources.find(({ url }) => (live ? python3Pathlib : python312Pathlib).test(url));
    return answer(source ? `encoding\n${source.url}` : "No matching Python documentation found.");
  }
  if (input.current_request?.includes("GAIA-PAYABLE")) {
    if (!toolTurns.length) return call(emailTool, { query: "North November purchase approval" });
    if (toolTurns.length === 2) {
      assert(enabled("read_artifact"));
      return { role: "assistant", content: null, tool_calls: [{ id: "gaia-read-warehouse", type: "function",
        function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: input.input_artifacts.find(({ name }) => name.endsWith(".csv")).id }) } }] };
    }
    if (toolTurns.length === 1) return call("read_artifact", { artifact_id: input.input_artifacts.find(({ name }) => name.endsWith(".pdf")).id });
    if (toolTurns.length === 3) {
      const [email, invoice, ledger] = toolTurns.map(({ content }) => JSON.parse(content));
      const approval = email.messages.filter(({ market, revision }) => market === "North" && revision).sort((a, b) => b.revision - a.revision)[0];
      const amounts = /INV17 (\d+)x(\d+) CN17 -(\d+) INV18 (\d+)x(\d+)/.exec(invoice.text);
      assert(amounts, "Unexpected invoice text: " + invoice.text);
      const [, billed, price, credited, heldQty, heldPrice] = amounts;
      const receipts = ledger.text.trim().split("\n").slice(1).map((line) => line.split(","));
      const received = receipts.filter(([, order]) => order === approval.order).reduce((sum, [, , qty]) => sum + Number(qty), 0);
      const returnQty = approval.qty - received;
      const deduction = email.messages.find(({ deductionOnReturn }) => deductionOnReturn);
      assert(!returnQty || deduction);
      const invoiceAmount = Number(billed) * Number(price);
      const creditAmount = Number(credited) * Number(price);
      const openAmount = Math.min(approval.qty, received) * Number(price);
      assert.equal(invoiceAmount - creditAmount - returnQty * Number(price), openAmount);
      const text = ["order,invoice,credit,deduction,net,held,evidence",
        `PO-17,${invoiceAmount},-${creditAmount},${-returnQty * Number(price)},${openAmount},0,${[approval.threadId, "INV17", "CN17", ...receipts.map(([id]) => id), ...(returnQty ? [deduction.threadId] : [])].join("|")}`,
        `PO-18,${Number(heldQty) * Number(heldPrice)},0,0,0,${Number(heldQty) * Number(heldPrice)},INV18|no-receipt`].join("\n");
      return call("save_text_artifact", { name: "purchase-reconciliation.csv", format: "text", text });
    }
    assert.match(toolTurns.at(-1).content, /Artifact ID:/);
    return answer("Reconciliation ready for review.");
  }
  if (input.current_request?.includes("GAIA-REFUND")) {
    if (!toolTurns.length) return call("read_artifact", { artifact_id: input.input_artifacts[0].id });
    if (toolTurns.length === 1) return call(gmailSearchTool, { query: 'from:finance@example.org subject:"refund reconciliation"' });
    const [file, mailbox] = toolTurns.map(({ content }) => JSON.parse(content));
    const { body, threadId } = mailbox.messages.find(({ from }) => from === "finance@example.org");
    const [, duplicate, original] = /^([A-Z0-9]+) duplicates ([A-Z0-9]+)\.$/.exec(body);
    const rows = file.text.trim().split("\n").slice(1).map((line, index) => {
      const [id, batch, pence] = line.split(",");
      return { id, batch, pence: Number(pence), line: index + 2 };
    }).filter(({ batch }) => batch === "current");
    assert(rows.some(({ id }) => id === original));
    const total = rows.filter(({ id }) => id !== duplicate).reduce((sum, { pence }) => sum + pence, 0);
    return answer(`${duplicate} duplicates ${original} | GBP ${(total / 100).toFixed(2)} | CSV rows ${rows.map(({ line }) => line).join(", ")} | ${threadId}`);
  }
  if (input.current_request?.includes("GAIA-GMAIL")) {
    const query = input.current_request.match(/GAIA-GMAIL\. (.+)/)?.[1] ?? 'from:ops@example.org subject:"Orchid order confirmed"';
    if (!toolTurns.length) return call(gmailSearchTool, { query });
    const evidence = toolTurns.at(-1).content;
    if (evidence === "The user declined this Gmail search.") return answer(evidence);
    if (query.includes("hyperbot-no-match-")) {
      const result = JSON.parse(evidence);
      assert.equal(result.messages?.length ?? result.resultSizeEstimate, 0, "Gmail search should return no matches");
      return answer("Gmail returned no matching messages.");
    }
    const reference = /SHIP-[A-F0-9]+|HYPERBOT-CHECK-[A-Z0-9]+/.exec(evidence)?.[0];
    return answer(reference ?? "No requested verification code was returned by Gmail.");
  }
  if (input.current_request?.includes("GAIA-MAIL") || input.current_request?.includes("GAIA-JOIN")) {
    if (!enabled(emailTool)) return answer("Mailbox unavailable.");
    const joined = input.current_request.includes("GAIA-JOIN");
    if (toolTurns.length === 0) return call(emailTool, { query: 'from:ops@example.org subject:"Orchid order confirmed"' });
    if (joined && toolTurns.length === 1) return call("read_artifact", { artifact_id: input.input_artifacts[0].id });
    const confirmed = JSON.parse(toolTurns[0].content).messages.find(({ subject }) => subject === "Orchid order confirmed");
    const reference = /SHIP-[A-F0-9]+/.exec(confirmed.body)[0];
    return answer(joined ? `${reference} | GBP 90.00` : reference);
  }
  return answer("Ready.");
}
