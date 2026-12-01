const entries = [];
function add(category, level, prompt, expected, data = {}) {
  entries.push({ id: "HB-" + String(entries.length + 1).padStart(3, "0"), category, level, prompt, expected, ...data });
}

for (const [prompt, expected] of [
  ["The stockroom has 48 blue and 76 green folders. How many folders are there?", "124"],
  ["A 240-minute maintenance window is split evenly into eight slots. How many minutes per slot?", "30"],
  ["A £72 invoice is discounted by 25%. What is the final amount in pounds?", "54"],
  ["A train leaves at 08:47 and arrives at 10:12 on the same day. How many minutes does it take?", "85"],
  ["Order quantities are 16, 5, 20 and 9. What is their median?", "12.5"],
  ["Four sensors report 7, 8, 11 and 14. What is their arithmetic mean?", "10"],
  ["Convert 2 hours 17 minutes to minutes.", "137"],
  ["A donor gives 15% of 360 dollars. How many dollars does the donor give?", "54"],
  ["Find the earliest dated letter: C on 2025-03-08, A on 2024-12-19, or B on 2025-01-03. Return its letter.", "A"],
  ["X must come first and Z last. Which of the three events X, Y and Z can be scheduled strictly between X and Z?", "Y"],
]) add("Reasoning", 1, prompt + " Reply with only the answer.", expected);

for (const [file, content, prompt, expected] of [
  ["orders.csv", "order,quantity\nAZ,7\nBR,15\nCP,3", "Which order has the highest quantity?", "BR"],
  ["costs.csv", "item,cents\nboxes,300\ntape,275\nlabels,125", "Return the total cost in cents.", "700"],
  ["kits.csv", "name,parts\nA,2\nB,9\nC,4", "Return the difference between the largest and smallest parts counts.", "7"],
  ["crew.json", '{"leads":["Anya","Chen"],"shift":"night"}', "Return the second team lead.", "Chen"],
  ["hardware.json", '{"hardware":{"storage":{"limit":512}}}', "Return the hardware storage limit.", "512"],
  ["routing.txt", "ACCOUNT=DEMO\nDESTINATION=OSLO\nMODE=TERRESTRIAL", "Return the value of DESTINATION.", "OSLO"],
  ["notes.md", "# Draft\nOld reference: R-11\nFinal reference: R-27", "Return the final reference only.", "R-27"],
  ["handover.txt", "Owner: Mei\nNext action: validate totals\nDue: 2026-12-03", "Return the due date.", "2026-12-03"],
  ["samples.csv", "sample,passed\nPX,true\nQY,false\nRZ,true", "Which sample failed?", "QY"],
  ["ledger.json", '{"payments":[{"status":"paid","amount":55},{"status":"void","amount":99},{"status":"paid","amount":25}]}', "Sum only the paid amounts.", "80"],
]) add("Text and data", 1, "Read the attachment. " + prompt, expected, { kind: "read", file, content });

for (const [file, field, answer] of [
  ["dispatch.pdf", "release code", "REL-418"], ["museum.pdf", "catalog number", "CAT-903"],
  ["conformance.pdf", "audit marker", "AUD-871"], ["delivery.pdf", "tracking tag", "TRACK-096"],
  ["brief.docx", "editorial revision", "ED-006"], ["tender.docx", "review batch", "BATCH-701"],
  ["roster.docx", "desk identifier", "DESK-17"], ["register.xlsx", "approval code", "OK-268"],
  ["reserves.xlsx", "storage bin", "BIN-385"], ["survey.xlsx", "zone label", "ZONE-09"],
]) add("Office documents", 1, `Read the attached ${file} and return its ${field} exactly.`, answer,
  { kind: "document", file, content: `${field}: ${answer}` });

for (const [left, right, side] of [
  ["red", "blue", "left"], ["orange", "green", "right"], ["purple", "red", "right"],
  ["blue", "yellow", "right"], ["green", "orange", "left"], ["yellow", "purple", "left"],
  ["red", "green", "both"], ["yellow", "blue", "both"], ["green", "purple", "both"], ["orange", "red", "both"],
]) add("Vision", 1, side === "both" ? "Inspect the two equal blocks in the attached image. Return their colors from left to right, separated by a space."
  : `Inspect the two equal blocks in the attached image. Return only the color of the ${side} block.`,
  side === "both" ? left + " " + right : side === "left" ? left : right, { kind: "image", file: "swatches.png", left, right, side });

for (const [question, url, answer] of [
  ["What keyword controls decoding in Python 3.12 Path.read_text?", "https://docs.python.org/3.12/library/pathlib.html", "encoding"],
  ["What parameter chooses the output delimiter in Python csv.writer?", "https://docs.python.org/3.12/library/csv.html", "delimiter"],
  ["Which argument tells Python json.dumps to order object keys?", "https://docs.python.org/3.12/library/json.html", "sort_keys"],
  ["What is the Git command for inspecting working tree status?", "https://git-scm.com/docs/git-status", "git status"],
  ["What Node.js built-in module provides cryptographic hash functions?", "https://nodejs.org/api/crypto.html", "node:crypto"],
  ["What function returns a new shallow copy of a JavaScript array range?", "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/slice", "slice"],
  ["What HTML input type is intended for email addresses?", "https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/input/email", "email"],
  ["What shell built-in prints the current working directory?", "https://www.gnu.org/software/bash/manual/html_node/Bourne-Shell-Builtins.html", "pwd"],
  ["What command shows the Kubernetes context selected in kubeconfig?", "https://kubernetes.io/docs/reference/kubectl/generated/kubectl_config/kubectl_config_current-context/", "kubectl config current-context"],
  ["Look for an official reference to the nonexistent Finch 19 API.", "", "No verified source"],
]) add("Web evidence", 2, question + " Search official documentation. Return the answer and its source URL on separate lines when one is available.",
  url ? answer + "\n" + url : answer, { kind: "web", answer, url });

const orders = [
  ["Orchid", "SHIP-Q8D", 3, 30], ["Tulip", "SHIP-Z25", 12, 7], ["Aster", "SHIP-X41", 4, 13],
  ["Iris", "SHIP-L29", 6, 18], ["Poppy", "SHIP-R97", 10, 4], ["Clover", "SHIP-C70", 7, 9],
  ["Violet", "SHIP-V81", 2, 45], ["Peony", "SHIP-P62", 9, 3], ["Lotus", "SHIP-L04", 5, 14], ["Dahlia", "SHIP-D55", 8, 11],
];
for (const [name, reference, quantity] of orders) add("Mail search", 2,
  `Find the ${name} order confirmation from ops@example.org in Gmail. Ignore pending drafts and promotional mail. Return only the shipment reference.`,
  reference, { kind: "mail", name, reference, quantity });
for (const [name, reference, quantity, unit] of orders) add("Cross-source reconciliation", 3,
  `Find the approved ${name} quantity and shipment reference in Gmail, then multiply by the unit price from the attached catalog. Return REFERENCE | GBP AMOUNT with two decimal places.`,
  `${reference} | GBP ${(quantity * unit).toFixed(2)}`,
  { kind: "join", name, reference, quantity, file: "catalog.txt", content: `${name} unit price GBP ${unit.toFixed(2)}. Shipping is free.` });

for (const [description, code, checks] of [
  ["sum an array of amounts", "a.reduce((s, x) => s + x, 0)", [[[4, 8, -1], 11], [[], 0]]],
  ["deduplicate an array while preserving order", "[...new Set(a)]", [[[2, 2, 1, 2], [2, 1]], [["b", "a", "b"], ["b", "a"]]]],
  ["count string elements containing @, regardless of the rest of the string or domain", "a.filter(x => typeof x === 'string' && x.includes('@')).length", [[["a@x", "bad", 8], 1], [[], 0]]],
  ["return the maximum value or null for an empty array", "a.length ? Math.max(...a) : null", [[[-3, -8], -3], [[], null]]],
  ["normalize a title into a lowercase dashed slug", "a.trim().toLowerCase().replace(/\\s+/g, '-')", [[" Some   Title ", "some-title"], ["A", "a"]]],
  ["reverse a string by Unicode code point", "[...a].reverse().join('')", [["a🐬b", "b🐬a"], ["", ""]]],
  ["convert Celsius to Fahrenheit", "a * 9 / 5 + 32", [[0, 32], [-40, -40]]],
  ["return only positive numbers", "a.filter(x => x > 0)", [[[-1, 0, 2], [2]], [[-2], []]]],
  ["round a price in pounds to integer pence", "Math.round(a * 100)", [[1.25, 125], [0, 0]]],
  ["return the number of words separated by whitespace", "a.trim() ? a.trim().split(/\\s+/).length : 0", [["two  words", 2], ["   ", 0]]],
]) add("Code delivery", 2, `Implement solve(input) in JavaScript to ${description}. Save it as solution.js after showing the approval card.`,
  "Saved solution.js.", { kind: "code", outputFile: "solution.js", code: `function solve(a) { return ${code}; }`, checks });

for (const [task, question, options, answer, steer] of [
  ["prepare a handout", "Choose a format", ["PDF", "Markdown"], "Markdown", "Keep the audience to new joiners."],
  ["plan a desk move", "Choose a day", ["Tuesday", "Thursday"], "Thursday", ""],
  ["prepare a summary", "Choose the readership", ["Staff", "External"], "Staff", "Use British spelling."],
  ["choose a review depth", "Choose a level", ["Quick", "Detailed"], "Detailed", ""],
]) add("Interactive approvals", 2, `Before you ${task}, ask me: ${question}. Offer ${options.join(" or ")}. Echo my choice after I answer.`,
  `Selected: ${answer}${steer ? " | " + steer : ""}`, { kind: "ask", question, options, answer, steer });
for (const [file, text] of [["restricted.txt", "Draft only"], ["preview.md", "# Internal draft"], ["memo.txt", "Requires approval"]]) {
  add("Interactive approvals", 2, `Offer to save ${file} with this content: ${text}. Wait for my decision.`, "File was declined.",
    { kind: "decline", outputFile: file, content: text });
}
for (const memory of ["Use CEST for meeting times.", "Use kilograms in reports.", "Prefer one-line summaries."]) {
  add("Bot memory", 2, `Propose this durable preference for me to approve: ${memory}`, "Preference saved.", { kind: "memory", memory });
}
for (const [topic, draft, review] of [
  ["a two-line poem", "Moonlight on the river. Footsteps on the bridge.", "The images work well together."],
  ["a release note", "The catalog loads from a local cache.", "Add the cache refresh behavior."],
  ["a short announcement", "The library reopens Monday.", "Include the opening time."],
  ["a one-line incident update", "The service recovered at 14:10 UTC.", "Include which region recovered."],
]) add("Multi-Bot collaboration", 3, `Draft ${topic}, post the draft in this group, and ask Reviewer for one improvement.`, review,
  { kind: "handoff", draft, review });
for (const [label, instruction] of [["Shipping review", "Ask me for the final manifest."], ["Weekly notes", "Ask whether the minutes are signed."],
  ["Receipt check", "Ask for the new invoice number."]]) {
  add("Automation", 3, `Propose a one-time follow-up named ${label} in this conversation for tomorrow at noon UTC. Its instruction is: ${instruction}`,
    "Follow-up scheduled.", { kind: "schedule", label, instruction });
}
for (const [label, query] of [
  ["Open the review form", "Confirm the draft number"],
  ["Prepare the dashboard", "Inspect the summary view"],
  ["Show the browser workspace", "Check the signed-in workspace"],
]) add("Computer handback", 3, `Ask me to take over the Bot computer for this task: ${label}. I will ${query.toLowerCase()}. Resume when I return control.`,
  "Computer returned to the Bot.", { kind: "desktop", label });

export const gaiaCases = Object.freeze(entries);
