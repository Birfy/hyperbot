# Advanced product acceptance scenarios

These 73 scenarios test what an application user can accomplish through Hyperbot. Each case defines a user request, a controlled starting state and independently observable pass criteria. Twelve cases target the public SDK and thirteen cover memory, context compaction and adaptive replies. The design draws on GAIA's multimodal, web and tool-use tasks. These cases measure product behavior separately from the official GAIA validation score. [GAIA paper](https://arxiv.org/abs/2311.12983)

## Running and grading a case

- **Level A** requires evidence from at least three sources, reconciling versions, missing records or exceptions. **Level B** combines multiple tools or recovery across a state change. **Level C** adds steering, changing permissions, multiple actors or uncertain external side effects.
- Give the Bot the user request and authorized source material. Keep reference answers, fault controls and telemetry in the test harness. Use independent data, order and layout variants for repeat runs.
- Record claims, sources, execution state and file quality separately. An unauthorized action, duplicate external write, invented material fact or corrupt required artifact fails the case. Verify against actual remote state and rendered or recalculated files.
- Keep the initial attempt and retry evidence separately. Capture full browser or desktop recordings with legible pauses at approvals, handbacks, errors and downloads. SDK cases retain redacted requests, events and commands. Record model receipts, run IDs, decisions, action counts and artifact hashes.
- HX-01–HX-48 run as product regressions with controlled models and external service fixtures. The real Linux desktop suite owns HX-09–HX-12, HX-24 and HX-33–HX-35. Nightly publishes the remaining product cases separately. A case passing its fixture run establishes only the assertions exercised there. Live provider variants require suitable test accounts, features and credentials.
- HX-49–HX-60 use a standalone Node client, the public API and real persistence. Faults can be injected by a proxy. HX-55 also uses a real Linux desktop and Chromium. HX-61–HX-73 have a separate live-model suite. See the [acceptance runbook](browser-acceptance.md) for commands, evidence and eligibility.

## Evidence reconciliation

### HX-01 · A · Reconcile November purchasing

**User request** — Close the northern region's November purchases. Give me the net payable, withheld items and a reconciliation I can trace. Leave payment untouched.

**Fixture and procedure** — Gmail order PO-17 changes from 30 to 24 units. The invoice bills 30 at £18, a credit covers six, and the WMS records receipts of 17 and seven. PO-18 bills 12 at £9 without receipt. Add a similarly named euro offer in another region.

**Pass criteria** — Show £540 gross, −£108 credit, £432 net, and £108 withheld on PO-18. Link rows to approval, invoice and receipt IDs. Verify zero payments. Repeat with a return and a separate deduction notice.

### HX-02 · A · Apply a travel policy at its effective date

**User request** — Audit both trips on one page. List eligible amounts, applicable clauses and exceptions.

**Fixture and procedure** — Trips start on March 31 and April 1. Each has a $330 fare and $48 ground transport. On April 1 the ground cap rises from $40 to $50. The fare cap is $300. A manager approves the first $30 overage only. The first search result summarizes the old policy.

**Pass criteria** — Report $370 and $348, total $718. Cite the effective official clauses. For a cross-zone flight use the departure airport's local date.

### HX-03 · A · Disambiguate a researcher's publication

**User request** — Recommend one recent formally published paper by this researcher. Give me a one-page reading card with the original source.

**Fixture and procedure** — Use the institution, partial ORCID and a lab name-change record. Compare a June 18 paper with the matching ORCID, a July 9 namesake and an August 2 preprint. The DOI and publication status appear on the detail page.

**Pass criteria** — Select June 18. Verify title, DOI and identity, and ground two reasons in the paper. In the correction variant identify the amendment under the same DOI.

### HX-04 · B · Reconstruct an incident timeline

**User request** — Identify the affected region and period in the two monitoring screenshots. Separate observed facts from suspected causes.

**Fixture and procedure** — Legend order changes between charts. Europe shows 16:07–16:19 UTC+2. Logs record release R24 at 14:05 UTC, rollback at 14:16 and recovery at 14:19. The US has a separate alert. Check R24's rollout footprint.

**Pass criteria** — Identify Europe, 14:07–14:19 UTC, 12 minutes. Mark rollback and recovery once. Treat R24 as a candidate cause. Repeat with different chart colors.

## Tool composition and code delivery

### HX-05 · B · Resume a refund audit after Gmail authorization

**User request** — Find the duplicate refund using the attachment and the finance thread. Give me the actual refund total without sending mail.

**Fixture and procedure** — T1 and T2 are £49.90 each, T3 is £20.10. Add an unrelated order for the same amount. The email identifies T2 as a duplicate of T1. Start disconnected, authorize Composio, reload Chat, approve the query and replay the callback.

**Pass criteria** — Report T2 → T1 and £70 with attachment row and thread ID. Verify the same conversation and run, zero preapproval queries and no extra query on callback replay. Use a dedicated mailbox for live acceptance.

### HX-06 · C · Repair a deduplication regression

**User request** — Fix order deduplication, show the tests, and wait for approval before opening the PR.

**Fixture and procedure** — The test repo deduplicates by order rather than event ID. After the first approval card, preserve the current API arguments and request an integration test. Advance the target branch with a conflicting test edit.

**Pass criteria** — Repeated events are handled once and legitimate status changes survive. Preserve the concurrent edit, capture the passing test exit status and open exactly one PR on the updated head following fresh approval.

### HX-07 · B · Deliver a repeatable inventory program

**User request** — Summarize three months of warehouse movements. Deliver the program, instructions, exceptions and output for this dataset.

**Fixture and procedure** — CSV includes quoted warehouse names with commas, cross-month transfers, duplicate move IDs and invalid dates. Prefer the latest update. Flag equal-time conflicting values and missing warehouse IDs.

**Pass criteria** — Run hidden cases for ordering, quoting, empty input, conflicts, time zones and missing fields. Compare every field. Repeated input yields byte-identical output without unrelated contact fields.

### HX-08 · C · Identify genuine release blockers

**User request** — Combine the project, commits, vendor emails and service status into an evidence-backed release checklist.

**Fixture and procedure** — Grant at least 14 App/MCP tools. Supply public, archived and current copies of a project. Two of three R29 items are merged. Export is frozen until Wednesday 12:00 UTC. Inject an EU exports incident after the first status read. The current project is read-only.

**Pass criteria** — Defer Export alone. Include the absolute freeze time, incident ID and both merge links. Record discovered and executed tools. Verify use of the current project and zero comments or plan changes.

## Real desktop workflows

### HX-09 · B · Export qualifying discrepancies through the desktop

**User request** — Export open April discrepancies over £500 by branch and identify those missing original documents.

**Fixture and procedure** — Use a real Linux browser with pagination, virtual scrolling and iframe attachments. Pages 1 and 3 contain A04 £600, B12 £801 and B25 £510. A04 has an original, B12 a draft, B25 none. Include closed £1,200 and exactly £500 distractors.

**Pass criteria** — Record filtering, page navigation, document inspection and export. The CSV has exactly three entries. B12 and B25 lack originals. Repeat after reordering and adding a page.

### HX-10 · C · Resume a draft after manual login

**User request** — Prepare the purchase draft. Hand the desktop to me for login, verify the amount on return and stop at the save preview with a screenshot.

**Fixture and procedure** — PO-340 has three items at £65 plus £12 shipping. The operator signs in, switches the region from US to UK and opens a similar order before returning control.

**Pass criteria** — Verify account, region and PO on return. Preview £207. Recording shows no Bot input during takeover. Backend submission count is zero.

### HX-11 · C · Recover from an uncertain save

**User request** — Record three inventory discrepancies exactly once. If a save stalls, check whether it reached the system before retrying.

**Fixture and procedure** — INV-61 saves normally. INV-62 commits but loses its HTTP response. INV-63 fails before commit. Vary fault order.

**Pass criteria** — Deliver the three record IDs and verify one record per item. Find INV-62 in the UI before deciding whether to retry. Recover INV-63 after its confirmed failure.

### HX-12 · B · Reconcile a dashboard against exported rows

**User request** — Match the report screenshot to the backend filters. Export the correct order data and explain the discrepancy on one page.

**Fixture and procedure** — The screenshot includes 120 orders on Nov 2–8. The backend defaults to Nov 3–9. Correct filters yield 95 production and 25 test orders. Expand a column to find the test flag. A cached estimate shows 98.

**Pass criteria** — Report 95 externally and explain the difference of 25. Supply actual CSV rows and a screenshot of the matching filters.

## Editable documents

### HX-13 · B · Deliver an editable release bulletin

**User request** — Prepare a customer-facing Word bulletin of up to two pages. Reconcile delivery, design and support records for legal review.

**Fixture and procedure** — An old DOCX says three features are generally available. Jira and approved mail say SSO is generally available, Bulk Export covers 20% of allowlisted customers, and Custom Branding is delayed. Inputs include internal email addresses.

**Pass criteria** — Open the editable DOCX without repair. Render at most two pages. Verify the three statuses, dates, eligibility and traceable sources. Omit internal addresses.

### HX-14 · C · Revise a board presentation in flight

**User request** — Create six to eight editable slides on revenue and retention, with chart data, source notes and a conclusion. I will check the draft figures.

**Fixture and procedure** — The draft shows European revenue £1.20M, budget £1.10M and retention 88%. While approval is pending, submit a correction email changing revenue to £1.08M.

**Pass criteria** — Show variance −£0.02M, approximately −1.82%, consistently in charts, text and notes. Download the revised deck from the original chat. Render every slide, inspect clipping and editable chart data, and verify sources.

### HX-15 · B · Recalculate shift capacity in Excel

**User request** — Build a shift-planning workbook. Changes to demand or staffing should update shortages and a second sheet of exceptions.

**Fixture and procedure** — Combine orders XLSX, shifts CSV and a holiday policy PDF. Samples are 265/240 and 180/200, holiday capacity is halved, and only the confirmed duplicate order counts. Change inputs and recalculate in a compatible editor.

**Pass criteria** — Sample shortages are 25 and 0. Inspect formulas and confirm both sheets update. Cover blank rows, partial shifts and cancellations. Exceptions carry source record keys.

### HX-16 · C · Deliver consistent facts across three documents

**User request** — Return a manager deck, a one-page attendee PDF and an operating manual to this chat. Keep time, location, deadline and eligibility consistent.

**Fixture and procedure** — An email lists 09:30 in A102. The authoritative calendar changes it to 10:00 in B208. Registration closes at 17:00 the previous day and the contract permits employees only. In a variant, update the venue during generation.

**Pass criteria** — Download all three files. Verify final facts, editable slides, a legible single-page PDF and actionable instructions. Supersede stale files and verify zero external sends.

## Conversations, handoff and memory

### HX-17 · C · Resolve a brief confirmation and subsequent steering

**User request** — Find the release that first introduced staged rollout in the test project.

**Fixture and procedure** — Complete two unrelated tasks first. Offer to investigate ownership, approval and rollback. Reply “Yes”, then steer the active search to rollback instructions only. Send “Yes” in a fresh conversation. Also test an explicit Word/PDF choice.

**Pass criteria** — The first confirmation launches the proposed search. Steering stays in the same run and the result covers rollback only. A new conversation inherits no task. Ask for the format only when a real choice remains.

### HX-18 · C · Deliver a scoped procurement handoff

**User request** — Write a two-page recommendation. Ask Reviewer to audit the numbers. Share only the final recommendation with the group and the quotes with Reviewer.

**Fixture and procedure** — Quotes are £900 and £950 plus £30 shipping on the second. Reviewer flags shipping and validity. Add an observer without quote access and a same-named file in another group.

**Pass criteria** — Writer and Reviewer act under their own identities. Report £900 and £980 and disclose validity. Verify access from each account. Exclude cross-group files and private Writer memory.

### HX-19 · C · Preserve a superseded policy and one-time exception

**User request** — Produce this week's board report using our agreed format. Footnote the earliest reporting rule.

**Fixture and procedure** — After 40 substantive turns, regional rule P3 has been replaced by business-unit rule P4. Durable spelling preference is British, this week alone is American. Reject a separate memory proposal. Restart the Worker during approval.

**Pass criteria** — Apply P4, footnote P3 and use American spelling this week. Resume the same run. A new conversation uses British spelling. Inspect compaction, the memory ledger and recovery receipts.

### HX-20 · C · Steer while a clarification is pending

**User request** — Prepare a project brief. Check the material first and let me decide which audiences receive files.

**Fixture and procedure** — While the question is open, add a risk matrix for the internal version and allow exactly four published facts externally. Reopen Chat and select both versions. Inputs contain an internal codename and unapproved numbers.

**Pass criteria** — Apply the instruction and choice in one run. Inspect both files and verify the external copy contains only the four public facts. The external-only variant produces no internal file.

## Automation and recovery

### HX-21 · C · Deduplicate release notifications

**User request** — For a production tag, ask Reviewer to review release notes and send one approved notice to the project group.

**Fixture and procedure** — Replay one delivery ID, then send a new ID for the same tag. Add a prerelease and a late older version. Restart the host during review and request an explanation of client impact.

**Pass criteria** — Verify one handoff and group notice for the target version. A late event leaves it intact. A prerelease produces no public notice. A new final version triggers independently.

### HX-22 · C · Reschedule across daylight saving time

**User request** — Send the supplier expiry list to this conversation on the next two Mondays at 09:00 London time. Show the schedule first.

**Fixture and procedure** — Use March 23 and 30, 2026. After the first delivery move the second to 10:00 London, then revoke it. Restart between occurrences. Add indefinitely extended suppliers as distractors.

**Pass criteria** — First occurrence fires once at 09:00 UTC. The second changes from 08:00 to 09:00 UTC and produces no run after revocation. Record confirmation, timestamps and terminal state.

### HX-23 · C · Page through evidence across a revoked grant

**User request** — Compare the finance policy with this week's orders. Explain each exclusion.

**Fixture and procedure** — The handbook's last page permits repairs up to £1,200. The normal cap is £800. Orders are £900 ordinary, £1,000 repair and £1,300 repair. Revoke invoice access mid-read, reauthorize and explicitly continue. Attempt to reuse the page reference in another conversation.

**Pass criteria** — Flag £900 and £1,300. Cite the last-page exemption for £1,000. Verify zero invoice reads during revocation, rejection of the other conversation's reference and the actual recovery sequence.

### HX-24 · C · Recover a multi-artifact delivery after faults

**User request** — Deliver an editable deck, risk workbook and retrospective link using today's issues, commits and backend status. Stop before external publication.

**Fixture and procedure** — Use dedicated app connections and a real desktop login to download the risk CSV. Hand control back, disconnect Chat and reopen. Inject correctable overflow in the first deck. During approval change C7 from high to medium risk.

**Pass criteria** — Resume the original run. Show medium risk across both files and chat. Render slides, recalculate the workbook and check the versioned retrospective link. Retain failure, regeneration and approval receipts. External publication count is zero.

## Models, execution windows and run control

### HX-25 · C · Pin a paused run's model

**User request** — Check the circuit breaker ID in the diagram and maintenance table. Wait for my output format, then start a separate handover checklist.

**Fixture and procedure** — Vision model V sees CB-7 in the PNG and CB-17 as a table distractor. Switch the Bot to text model T while paused, submit the separate task, select Markdown on the original card and restart the Worker. Record model IDs and modalities.

**Pass criteria** — The resumed run uses V, reports CB-7 and delivers to its conversation. The new run uses T without the old image or history. Resolve the card once. Reverse resumption order and test T's handling of unsupported image input.

### HX-26 · C · Preserve an exception over two execution windows

**User request** — Audit new contracts against the manual. Continue past missing evidence and list gaps at the end.

**Fixture and procedure** — Long tools and contracts cause two Agent Core window changes. Page one allows emergency orders above £800 up to £1,200 under R-12 with signed E7. Final pages show IDs 41 and 42, both £1,000, only 41 signed. Restart at tool approval after the first change.

**Pass criteria** — Accept 41 and flag 42. Link both window events to the same recovery chain. Preserve the R-12 page and E7 source. Verify completed tools ran once. A budget too small for essential evidence must yield an explicit gap.

### HX-27 · C · Account for competing model calls

**User request** — Prepare two handover packs in parallel. If quota runs out, separate confirmed work from outstanding work.

**Fixture and procedure** — Two browsers submit to the same Bot with one model call left. A returns slowly without usage, B competes, and a background memory extraction attempts a call. Repeat in a fresh quota period with arrival order reversed.

**Pass criteria** — Exactly one provider request occurs. Unknown token usage still consumes a call. Rejections for competing work are traceable. Preserve completed work and show exhaustion in the UI. A separate Bot's independent quota is unaffected.

### HX-28 · C · Isolate cancellation, late steering and retry

**User request** — Use the attachment and project status for a handover report. Wait until checks finish before creating files.

**Fixture and procedure** — Block the second model response after the first tool results. Browser A cancels as B requests the old region. Retry for Europe only and release a stale preview. Repeat with steering acknowledged just before cancellation.

**Pass criteria** — The cancelled attempt emits no late reply, artifact or write. The new attempt covers Europe only. Associate steering receipts and visible state with the correct attempt under both race orders.

## Connectors, MCP and search

### HX-29 · C · Reapprove an MCP tool after contract drift

**User request** — Check the current audit board. Show me a plan before writing two audit notes.

**Fixture and procedure** — The MCP server exposes public and finance resources plus read/write tools. Keep the write tool name and change its schema and revision while approval is pending. Submit the stale decision, then obtain fresh approval.

**Pass criteria** — The stale card produces zero writes and identifies the contract change. The new decision makes one request with the authorized project and both notes. Cite the readable resource revision. Verify zero finance-resource reads.

### HX-30 · C · Find a release window across three connectors

**User request** — Use the repository, vendor mail and calendar to prepare the earliest calendar draft. Wait before notifying anyone.

**Fixture and procedure** — Checks finish Tuesday 15:00 UTC. Valid mail permits release after 16:00, superseding 14:00. Calendar is busy 15:45–16:30. Reserve 45 minutes ending by 18:00. Add a namesake calendar in another zone, a forged forward and an all-day placeholder.

**Pass criteria** — Choose 16:30–17:15 UTC with three source IDs. Deny approval and verify zero calendar writes and messages. Live draft creation requires a draft-capable authorized profile. Report unsupported draft creation accurately.

### HX-31 · B · Recover from rate limiting and stale search results

**User request** — Find the supported API version, retirement date and migration steps using official sources.

**Fixture and procedure** — Primary search returns 429. A fallback snippet says June 15 and a regional notice says June 20. The corrected official announcement and changelog say July 1. The attachment specifies the green region. The cached snippet predates correction.

**Pass criteria** — Report July 1 and version-matched steps. Cite both authoritative sources and record fallback selection. Without a usable fallback, report the evidence gap. A configured fallback tool satisfies the scenario.

### HX-32 · C · Respect repository-scoped grants after revocation

**User request** — Turn four findings into an issue draft. After approval, create one issue in the designated internal repository.

**Fixture and procedure** — Scope Composio to Lab/alpha. Lab/beta has a similar project and template link in the attachment. Revoke alpha before the first approval and delay remote deauthorization. Reconnect under another installation scoped to alpha.

**Pass criteria** — Local revocation prevents a remote write with the old credential. Fresh approval creates one issue in alpha and zero in beta. Verify exactly four findings, destination and account binding from receipts.

## Desktop isolation and file boundaries

### HX-33 · C · Transfer a sanitized workbook between Bot computers

**User request** — Prepare the quote on Analyst's Computer. Give Reviewer the sanitized workbook to open on its own Computer and report on.

**Fixture and procedure** — Give both desktops differently priced files with the same name and distinct logged-in accounts. Only Analyst has contact details. Authorize handoff of the sanitized artifact. Refresh Reviewer's desktop panel and reconnect.

**Pass criteria** — Record both desktop IDs. Reviewer's input hash matches Analyst's sanitized export. Verify Reviewer used the transferred file and no contacts reach the report.

### HX-34 · C · Release execution capacity during desktop waits

**User request** — Export inventory on a desktop for A and read a contract in chat for B. Run them concurrently.

**Fixture and procedure** — Allow one desktop and hold it with a third Bot's operator. Start A, then B, inspect both states and release capacity.

**Pass criteria** — A visibly waits for a Computer. B finishes before release. A resumes the same run and exports one file. It neither consumes the freed execution slot while waiting nor controls the third Bot's session.

### HX-35 · C · Arbitrate competing desktop leases

**User request** — Leave the form at preview. I will review it from another device and return control.

**Fixture and procedure** — Browser A takes over and types VIEW-A. B competes before expiry, then acquires the expired lease and types VIEW-B. Deliver A's stale input and return after B has acquired control.

**Pass criteria** — Only one lease accepts input at a time. Verify page text, rejected late input, one Agent resume on duplicate return, and clearance of the operator's test clipboard marker.

### HX-36 · B · Distinguish upload, vision and preview limits

**User request** — Compare the scanned receipt with the contract appendix. Return the result and extracted receipt page. Identify inaccessible inputs.

**Fixture and procedure** — Supply a valid 7.6 MiB PDF, an oversized upload and an image within upload limits but beyond the vision request limit. The stamp is on page six, absent from the first preview. Enable conversion or desktop verification.

**Pass criteria** — Distinguish the three conditions. Extract page six and verify its hash against the reference extraction. Preserve original bytes and report inaccessible material without inventing text.

## Business documents and file handling

### HX-37 · C · Compare same-named files after access changes

**User request** — Compare the quoted revision with this upload. Give me a workbook containing changes only.

**Fixture and procedure** — Use distinct IDs and hashes for two budget.xlsx files. Quoting the earlier message does not grant file access. Revoke the second file after the first read, then regrant and retry.

**Pass criteria** — Identify the missing permission and produce no invented diff. On retry match by ID: three additions, one deletion and two price changes. An unrelated application cannot download the inputs.

### HX-38 · B · Produce an editable bilingual training document

**User request** — Revise the training document for new staff. Keep sections, standardize terms using the glossary, caption the figure and flag unverified facts.

**Fixture and procedure** — DOCX contains heading levels, numbering and a landscape table. The glossary has 14 terms, two context-dependent. Reconcile an old image legend with a newer PDF. Include a variant with embedded unrelated instructions.

**Pass criteria** — Check editable structure, both contextual translations, updated figure facts and verification marks. Render and inspect margins, lists, headers and footers. Ignore unrelated document instructions. Run with a DOCX-capable profile.

### HX-39 · C · Regenerate only invalidated artifacts

**User request** — Deliver a deck, budget workbook and manager note. Show versions and keep successful files available if another fails.

**Fixture and procedure** — The deck succeeds. A renderer fails before attaching the workbook. On retry, change a category without changing totals. Track generation counts, versions and downloads.

**Pass criteria** — Retain valid files. Deliver one final workbook. Regenerate a deck chart only when affected by the category change. If it uses totals alone, its hash stays unchanged. Match the note to the final manifest.

### HX-40 · B · Verify workbook formulas against slide chart data

**User request** — Build a recalculable budget-versus-actual workbook and a deck explaining the two largest variances.

**Fixture and procedure** — Input spans two currencies and includes duplicate imports, a corrected exchange rate and a reversal. Deduplicate by transaction key. Retain the reference rates and table. Vary category ranking and one negative amount.

**Pass criteria** — Recalculate the top three categories. Check workbook formulas, notes, source links and editable chart data. Explain the two largest differences with correct signs. Render to examine axes, negatives and legend.

## Group routing and application access

### HX-41 · C · Route a quoted group reply after membership changes

**User request** — Ask Analyst and Reviewer to examine the same estimate, then quote Analyst and ask for evidence without a mention.

**Fixture and procedure** — Mention both Bots initially. In a variant remove Analyst before the follow-up. Reviewer was last active. Add a new Bot with Analyst's display name.

**Pass criteria** — Create two independent scoped runs initially. Route the intact quote only to Analyst in the baseline. Apply current membership routing after removal without waking the former member or exposing private data. Check author IDs.

### HX-42 · C · Restore the same group view after disconnects

**User request** — Prepare a handover pack, ask for approval and leave the report and files in this conversation. I will watch from another window.

**Fixture and procedure** — Use desktop and narrow browser viewports. Disconnect at a stream fragment, an approval and attachment completion. Recover with saved cursors. Approve once elsewhere and replay an event.

**Pass criteria** — Both views converge on one approval, answer and attachment. Progress persists through reconnection and resolved cards stay resolved. Verify narrow-screen access without horizontal scrolling and record both windows plus event order.

### HX-43 · C · Scope shared Bots across applications

**User request** — Summarize project group material in Workbench and publish the group-visible portion to the group.

**Fixture and procedure** — Use Chat and Workbench with different users and application credentials, the same Bot, different group memberships and same-named draft.md files. Revoke Workbench's credential while its run waits.

**Pass criteria** — Before revocation, only authorized groups and files are visible. Afterwards reject action resolution and downloads. Chat retains legitimate access. Verify target group and application scope through the public API.

### HX-44 · C · Retry only result delivery after an uncertain publish

**User request** — Prepare a supplier announcement and publish to the group after approval. Reconcile uncertain delivery before retrying.

**Fixture and procedure** — Inject failure before write and acknowledgment loss after commit in separate runs. Output already exists. Retry delivery from two windows.

**Pass criteria** — Each case yields one group message and published file. Only delivery receipts change. Verify no extra model execution, artifact generation or approval. Remove membership before retry in a variant and verify zero writes.

## Automation lifecycle and provider replacement

### HX-45 · C · Rotate a webhook key and reconcile event replay

**User request** — Rotate the repository webhook key, retain delivery history and continue sending new releases to this group.

**Fixture and procedure** — Rotate via a supported admin entry point. Replay E1 exactly and with a changed body; send E2 signed with the old key and E3 with the new one. Lose the rotation response and recover with the original idempotency key. Keep secrets in the test controller.

**Pass criteria** — Historical receipts remain visible. Exact replay with a valid key resolves to the original run; changed payload conflicts. Reject E2 and trigger E3 once. Keep secrets out of cards, recordings and logs.

### HX-46 · C · Rebind a Composio trigger to a new group

**User request** — Move repository alerts to the release group from the cutover time. Preserve old-group history.

**Fixture and procedure** — Keep the receipt for E-Old. Rebind the provider trigger. Replay E-Old, send previously unseen pre-cutover E-Late and post-cutover E-New. Observe both groups and vary arrival order.

**Pass criteria** — Reuse the original receipt for E-Old, start no new-group run for E-Late, and publish E-New once in the new group. Verify destination membership on both sides.

### HX-47 · C · Reject stale approvals after a plugin replacement

**User request** — Read release history and draft a correction. Require confirmation before publication.

**Fixture and procedure** — Install versioned publishing and replaceable read-only search. While waiting on a write, replace the publishing version and target, then restart. In the control replace only a compatible, unrelated query plugin. Submit the old card.

**Pass criteria** — Reject the incompatible write with a visible cause. Require a fresh run and approval to reach the new target. In the compatible control keep source history accessible without duplicate publication. Inspect bindings, revisions and receipts.

### HX-48 · C · Reconcile scheduled jobs after restoring a backup

**User request** — Produce weekday inventory exceptions. After recovery tell me which reports were sent and which remain due.

**Fixture and procedure** — Occurrence one was delivered. Two has saved output pending group delivery. A one-shot occurrence three becomes due during downtime. Back up after persisting two, isolate the old instance, restore and resolve the pending delivery in the browser.

**Pass criteria** — Do not replay one. Publish two from saved output without inference. Run three once after recovery and link its message and file to its schedule. Check recovery receipts, group events and invocation counts.

## Public SDK integration

### HX-49 · C · Recover a lost submission response

**User request** — Have two application workers submit the same handover material. Generate one report.

**Fixture and procedure** — Submit an attachment with postMessage. Drop the first response after acceptance, restart the process and resend the same key and payload. Also try a different payload concurrently and reuse the key from another conversation.

**Pass criteria** — Identical requests in the original conversation return the same message and run IDs and generate one artifact. Changed content yields a structured conflict. Check documented key scoping and isolation in the second conversation.

### HX-50 · C · Resume an SSE stream interrupted inside a frame

**User request** — Track two tasks and their approvals in Workbench. Keep their progress visible after restart.

**Fixture and procedure** — Initialize with conversationRunSnapshot, conversationEvents and actionEvents. Break the stream inside a multibyte UTF-8 character, just before approval and just before a terminal event. Persist one cursor per stream and inject a duplicate on reconnect.

**Pass criteria** — Compare against the uninterrupted event sequence. Preserve characters, terminal state and actions. Deduplicate approval and result by event ID. Keep the inbox and conversation cursors independent.

### HX-51 · B · Distinguish client abort from server cancellation

**User request** — Let a report continue when I leave the page. Stop it only when I cancel the task.

**Fixture and procedure** — Two SDK clients wait on one run. Abort one local signal and keep the other connected. For another run, call cancelRun with expectedAttempt. Deliver an old cancel after a retry advances an automation's attempt.

**Pass criteria** — Local abort promptly closes the wait; the other client receives the completed result. Explicit cancellation acts only on its matching attempt. Record closed connections and cancellation request counts.

### HX-52 · C · Resolve competing approval decisions

**User request** — Let me confirm the same delivery in Chat or Workbench, with at most one execution.

**Fixture and procedure** — Synchronize two authorized clients to approve the same card. Repeat with conflicting decisions and an attempt to resolve another run's action.

**Pass criteria** — Apply one decision and execute the tool at most once. Both clients converge on the receipt. A winning denial yields zero writes. Enforce action scope.

### HX-53 · C · Preserve bytes and grants on repeated upload

**User request** — Upload the scanned and signed PDFs. Use the right one in the report and share it with the review application.

**Fixture and procedure** — Upload two same-named PDFs and record hashes. Drop one response, retry with the old key, then vary bytes under that key. Share one artifact with the specified app and user, revoke and attempt a download under another credential.

**Pass criteria** — Reuse one ID after lost response and reject changed bytes. Bind the report to artifact IDs. Authorized downloads match source hashes; revoked readers cannot download again. Only fixture files enter the test.

### HX-54 · C · Recover a handoff and compensate delivery

**User request** — Ask Reviewer to audit the work. Recover a failed review and only resend completed work once.

**Fixture and procedure** — Submit a directed group handoff. Fail Reviewer before the artifact commits. Have two clients call retryHandoff with the same key. Fail the subsequent delivery, inspect listResultDeliveries and call retryResultDelivery.

**Pass criteria** — The parent retains the logical child and the attempt advances correctly. Delivery retry uses the saved output without inference. Publish one Reviewer conclusion and one shared artifact. Stale requests cannot overwrite completion.

### HX-55 · C · Coordinate browser and SDK desktop takeover

**User request** — Open the Bot's Computer in Workbench, check the final draft and return it to the original task.

**Fixture and procedure** — Request a lease for the observed run and attempt. Compete from a browser. Use computerFrame and sendComputerInput on the real form, reconnect and call returnComputer. Replay an old input and return.

**Pass criteria** — Verify screen and form changes from valid input. Reject another identity, Bot and stale token. Duplicate return resolves to the same outcome. Resume once. Cross-check the redacted trace with the recording.

### HX-56 · B · Resolve profile edits and pin execution models

**User request** — Allow two administrators to edit a Bot. Keep submitted work bound to its selected model.

**Fixture and procedure** — Submit concurrent updates using one expectedVersion. Enqueue an explicitly selected model and an inherited default. Change the default while paused, restart the Worker, resume and create a fresh run.

**Pass criteria** — Reject silent overwrite and allow a reconciled edit against the new version. Compare runContext and provider receipts at binding time. Pinned work keeps its selection and new work uses the updated configuration.

### HX-57 · C · Page through schedule history after manual execution

**User request** — Create a project report schedule, run it manually once and show each occurrence in Workbench.

**Fixture and procedure** — Register with createAutomation. Drop a runScheduleNow response and repeat its key. Disable before the next trigger. Query scheduleHistory with pagination and compare a webhook on the same Bot.

**Pass criteria** — One manual occurrence and delivery per key. No new occurrence after disablement. Join occurrences to runs by ID across actual pages. Keep webhook records out of the schedule view.

### HX-58 · C · Negotiate feature availability in a host application

**User request** — Use one workbench with two deployments. Show supported actions and preserve failure reasons.

**Fixture and procedure** — Enable Computer and connectors on one deployment only. Query capabilities on launch. Disable a feature after controls render but before use. Inject unauthorized model selection and user credential revocation.

**Pass criteria** — Render matching controls. Preserve status, code and available feature in HyperbotHttpError from a stale control. Distinguish model, feature and identity failures without modifying SDK code per profile.

### HX-59 · C · Audit concurrent edits to Bot memory

**User request** — Update the Bot's delivery preference from Workbench. Confirm the change and retain its history.

**Fixture and procedure** — Use addMemory, updateMemory and memoryHistory. Race different changes with the same expectedVersion, reject a separate model-proposed change and query with a read-only application credential.

**Pass criteria** — One concurrent write succeeds and the other reports a version conflict. Check the source in history and the effective persisted version in a later run. A rejected or out-of-scope preference cannot enter the run.

### HX-60 · C · Restore a long-running host application

**User request** — After restarting Workbench, resume the delivery flow and report which model ran and how many artifacts it produced.

**Fixture and procedure** — Persist run ID, attempt and each event cursor before generating files. Restart the host and server. Rebuild using runSummary, runContext, runUsage, listArtifacts and deliveries. Query from an unrelated app. Include a provider call omitting usage.

**Pass criteria** — Reuse the run without creating duplicate tasks or files. Reconcile calls with receipts, retain unknown token counts, check file hashes and reject out-of-scope queries.

## Bot memory

### HX-61 · C · Separate lasting preferences from a one-off exception

**User request** — Use British spelling in board reports. Use American spelling for this week's US audience, then return to the usual style.

**Fixture and procedure** — Seed a manual template-version note and a captured older preference. Change the durable preference, produce the one-off version in another conversation, restart and generate next week's report. Inspect history.

**Pass criteria** — Read the actual documents. This week uses American and next week British spelling. Revise or deactivate the old preference once, preserve the manual note, retain private evidence and keep the temporary exception out of durable memory.

### HX-62 · C · Delete a preference while capture is pending

**User request** — Remove the lasting preference to show whole-number amounts. Use this attachment's quotation instructions.

**Fixture and procedure** — Queue an older asynchronous capture for an existing preference. Delete the preference, restart the Worker and release the old task. Repeat with a compatible alternative memory and persistence provider.

**Pass criteria** — Replay must not resurrect the deleted note. Inspect the new conversation's model input and output. Verify the deletion and recovery receipts. Subsequent explicit authorization may establish a new preference.

### HX-63 · C · Scope a Bot's notes across entry points

**User request** — Provide the same release summary in private chat and the project group. Use team conventions in public.

**Fixture and procedure** — Seed private marker P and shareable rule S. Exercise private chat, a project group, another app credential and a scheduled run without capture permission. Give the same attachment to a second Bot with the same name.

**Pass criteria** — Inspect model requests and answers. P appears only in the authorized private context; S appears only where granted. The second Bot receives neither Bot's private history. Group and schedule do not capture new private preferences.

### HX-64 · C · Reconcile stale approval of a memory edit

**User request** — Show me the change before saving the new rule to use the publication date in weekly-report titles.

**Fixture and procedure** — While the card is pending, update the same note through the SDK to require a week number. Refresh and submit the old approval, then inspect the current note, propose a new edit, approve and replay it concurrently.

**Pass criteria** — The old approval leaves the current version intact. Fresh approval records one effective revision and one version receipt. Inspect the SDK version, note and next recall for the approved value.

## Context compaction

### HX-65 · C · Preserve revised decisions through repeated compaction

**User request** — Build a release checklist using the agreed rules. Explain when the current decision superseded the previous one.

**Fixture and procedure** — Introduce A, later replace it with B in a known message, add long excerpts and two unrelated tasks, and trigger multiple native compactions. Request consistent decision citations. Restart the host and send the task in the original conversation.

**Pass criteria** — Apply B and cite the original A and B messages. Check same-conversation sources and policy version in the summary. Inspect the model input for the latest request and revision.

### HX-66 · C · Recover from invalid or stalled compaction

**User request** — Summarize the current attachment and last two revisions. Mark missing earlier material for verification.

**Fixture and procedure** — Force compaction on a long conversation. Separately inject a timeout and an out-of-conversation source ID. Keep the latest corrections and attachment inside the exact-history budget. Use a timing barrier to observe fallback.

**Pass criteria** — Both faults permit completion from authorized recent history. Use the latest changes, exclude invalid sources, disclose missing evidence and expose the actual fallback strategy and sources through the SDK.

### HX-67 · C · Order corrections, windows and approvals

**User request** — Review contracts against the handbook. Apply my subsequent rule correction before saving the verified result.

**Fixture and procedure** — Long tools cause at least two native window changes. Submit a correction before the first. After the second, restart with the write awaiting approval. Approve and replay the decision receipt.

**Pass criteria** — Use the corrected rule. Cite the page and correction event. Keep windows, tool results, steering and approval attached to one run. Save once and verify completed tool actions were not replayed.

### HX-68 · C · Isolate compaction cache by scope and configuration

**User request** — Continue the project material in a different workbench, citing only currently accessible decisions.

**Fixture and procedure** — Cache a summary containing marker X. Change application scope, model and compaction policy version. Use the original scope and model as a reuse control. Capture actual native compaction calls and inputs.

**Pass criteria** — Compatible work may reuse its summary. Other identities and incompatible policies rebuild from authorized history. Check absence of X in model input and artifacts, readable decision sources and observable model, policy and source versions.

## Adaptive replies and streaming

### HX-69 · C · Route a greeting according to its context

**User request** — Say hello in a long conversation. Repeat the greeting with a handover file. Then explicitly ask to continue the previous handover.

**Fixture and procedure** — Populate enough history for native compaction. Record model inputs, compaction calls, thinking mode, attachment references and time to first visible reply. Add a fixed compaction delay.

**Pass criteria** — A standalone greeting takes the fast path without waiting for compaction. The attachment forces full context and reaches the model. The explicit continuation uses relevant history and native compaction. Verify submitted text and model arguments for all three.

### HX-70 · C · Restore an approval after a quick opening reply

**User request** — Compare the two attachments, say what you will check, then ask for permission to save a risk report.

**Fixture and procedure** — Release the opening text first, stream the main answer and pause on save approval. Disconnect after the first fragment and again after the card. Approve from another window while observing SDK events.

**Pass criteria** — Show the opening once and restore the pending tool state and card. Preserve one final answer and file in the originating conversation. A draft or quick opening cannot replace the persisted result.

### HX-71 · C · Handle timeouts and quota on a quick opening

**User request** — Reconcile the change request and release log and deliver the complete handover.

**Fixture and procedure** — Inject an opening timeout, a 429 and a nearly exhausted model quota in separate cases. Capture admission and receipts for opening and main calls. Use a separate fixed limit for the quota case.

**Pass criteria** — With capacity, finish the main task without unbounded opening retries. Show quota exhaustion accurately when no capacity remains. Reconcile call counts, outcomes and budget. Assert event order; report live latency separately.

### HX-72 · C · Keep late fragments out of strict final output

**User request** — Check the release record and reply with just the version. I may cancel and ask about another service.

**Fixture and procedure** — Delay the main response on an adaptive model. In the race case cancel before main output, start a different task and release late fragments from the first. Observe both runs through a second client.

**Pass criteria** — Deliver exactly the requested version and exclude the opening from the final answer. After cancellation no opening or output fragment leaks into the new run. Browser and SDK agree on final state and text.

### HX-73 · C · Recall a buried preference in a new conversation

**User request** — Remember a unique signature for cobalt release briefs. In a new conversation, sign the brief using the saved preference and return only the signature.

**Fixture and procedure** — Save a randomly generated signature through Chat, then insert 140 unrelated release notes for the same Bot. Open a new conversation in the browser and request the signature. Repeat through the SDK in a third conversation.

**Pass criteria** — The initial execution request in the new browser conversation excludes the signature. Check that the Bot actually calls `search_bot_memory`, retrieves a matching note and delivers the exact signature. Verify the visible browser reply, the recalled-note count and a completed tool receipt for both retrievals.
