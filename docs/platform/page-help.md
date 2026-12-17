# About DS2 pages

Generated from `DS2_Frontend/src/help/pageHelp.js`. Run `node scripts/docs/generate-page-help.js` from DS2_Backend; `--check` verifies this file. The shared information button uses this same content.

## Clients

Route: `/clients`

- What: Find client contact details, work, statements and money history in one place.
- Use: Search for an existing client before creating another. Open the client profile for their records.
- Business effect: Contact changes do not create charges or payments. Financial activity remains separate for each of our businesses and is recorded in the audit history.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Edit contact details when needed. Clients with financial history cannot simply be deleted; correct their records through the matching workflow.

## Work entries

Route: `/work/entries`

- What: Record time and charges for a client and the business doing the work.
- Use: Choose the client, our business and job before entering work. For money received, open Receive payment from the Payments & credits menu.
- Business effect: Billable work adds to unbilled work, not billed revenue until finalized. A billing rule can save a line as not billable; the form then says why. Time rounds up once to the business’s billing increment (six minutes unless the business is set to 1, 5, 10 or 15); actual effort and captured staff cost support reports.
- Who: Managers, admins, super admins and the legacy owner role can use this page. Only admins and super admins may use Bill anyway, with a reason.
- Correcting mistakes: Edit or delete unissued work. Bill anyway re-saves the same line as billable; save or undo other edits first. Finalized work is locked; an admin uses a credit memo or Void and rebill. Generated recurring fees are changed through their period controls.

## Client jobs

Route: `/work/jobs`

- What: Organize the services and rates used for a client’s work.
- Use: Search within the selected client and business. Create a job before recording work that needs it.
- Business effect: A job alone creates no receivable or cash. Its rates guide new work; historical issued charges stay unchanged. Changes are audited.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Edit eligible job details. Referenced jobs may require correction of their dependent records before deletion; sent records stay locked.

## Work review

Route: `/work/review`

- What: Review imported time, client and job matches, rates and held entries before billing.
- Use: Resolve missing or incorrect information here; use Business assignments for unresolved tracker business names. A “No matching job” hold lists up to three suggested job types, each with a “Post to …” button that posts the entry to an open job of that type, created only if none exists.
- Business effect: Only accepted billable work reaches billing. A suggestion counts as posted only when the entry is actually posted; otherwise it stays held. Covered recurring time remains separate from excess billable work; saved corrections retain their actor and reason.
- Who: Managers, admins, super admins and the legacy owner role can use this page. Managers and admins may use the “Post to …” buttons. In Grouped, managers and admins can post up to 200 lines with the same suggested action and a reason. Check the result for each line. Open entries that need a client match one by one in Needs review.
- Correcting mistakes: Fix unissued work with a reason and recheck the client and business. If a post cannot be confirmed, retry it: the retry cannot post twice. Issued work requires an admin correction document.

## Business assignments

Route: `/work/review/entities`

- What: Resolve tracker entries whose business name could not be matched safely.
- Use: Choose the actual business for new held work. Use Billing businesses to maintain names and exact aliases.
- Business effect: Resolving new work can make it eligible for billing in that business. Historical tracker attribution alone does not move old balances; decisions are audited.
- Who: Admins and super admins manage business assignments.
- Correcting mistakes: A reason is required. Move only eligible unissued work; already issued records need an admin correction. Never create a business from a mistyped client name.

## Possible duplicates

Route: `/work/duplicates`

- What: Review records that may represent the same work or money more than once.
- Use: Compare the records and source evidence. Dismiss a false alarm; use the sent-record correction process for a finalized duplicate.
- Business effect: Flagging or dismissing changes no balance. Removing a permitted duplicate changes its financial effects and leaves audit evidence.
- Who: Managers and admins may review and flag. Only admins and super admins may remove a record that holds money, without a second approver.
- Correcting mistakes: A flag never unlocks sent records. Removal cannot erase issued evidence; use an admin correction and keep a clear reason.

## Create invoices

Route: `/billing/create`

- What: Prepare and finalize each client’s statement for one of our businesses, for work through a date you choose.
- Use: Pick the Work through date (default: the last day of last month, never after today). Only unbilled work dated on or before the Work through date is billed, except generated recurring charges, which are included if dated on or before today; other later work waits for the next statement, so a gap never strands work. Choose “Select all eligible clients” to check the visible clients. Select clients with credit balances or clients already billed today individually. Search and filters keep checked clients in the batch. Review the selected count and invoice total. Leave a client unchecked to carry their unbilled work forward to the next bill. Review recurring charges, balances and credit, then tick what to produce and choose the button that names it (Create draft PDFs to preview, Create CSV, Create CSV and draft PDFs, or Finalize invoices), or choose Prepare for approval to freeze the selected statements (one client works for a one-off bill). Changing the date or business reloads the balances, and billing waits until the balances for that date and business have loaded; only the selected business’s balances and checks are shown. Open drafts for the business are listed with their frozen totals, work-through date and status, even when the client is no longer in the balance list; the list is read again when the page opens, the business changes, after prepare, approve, discard or send, and when preparing is refused because of a conflict. Clients with an open draft in that list are marked Waiting for approval. An inactive business can be chosen to review or discard its open drafts; new billing, approval and sending are off for it. A Late work chip means lines dated before the last statement, included by default; a Checks chip lists problems found before billing, and finalize, CSV and send ask you to confirm when a selected client has checks. Before sending, checks are read again for each draft’s own business and work-through date; a draft whose checks cannot be read is not sent. A waiting statement is itself a check, so Send asks you to confirm when it is reported.
- Business effect: Finalize means sent and locked. New charges count as billed revenue; old debt carries forward without becoming new revenue or getting a younger age. Held credit is applied once. A draft prepared for approval freezes its lines and totals and writes no statement; while it is open, ordinary finalize and CSV for that client are refused. Sending a draft finalizes exactly the frozen lines; work entered later stays unbilled.
- Who: Managers, admins, super admins and the legacy owner role can use this page. Only admins and super admins can approve a draft; approval is optional and managers can send prepared or approved drafts.
- Correcting mistakes: Drafts stay editable. If anything in a draft changed before sending, the server refuses that draft and lists what changed: discard it with a reason and prepare it again. If preparing, approving or discarding cannot be confirmed (no answer or a server error), it may still have been saved: the drafts are re-read, so check them before trying again. If a send cannot be confirmed (no answer, a server error, an answer that does not cover every draft, or the page closed first), choose Retry send: it repeats exactly that request, so nothing is issued twice, and other drafts of that business wait until the server answers for every draft in it. The request is kept in this browser for your login and that business, even after reloading the page; it does not follow you to another browser or computer. If a retry keeps failing, discard the draft concerned and retry again. Finalized invoices and their records cannot be edited; admins use a credit memo, Void and rebill or the specific bounced-check process, and can write off late work. Credit statements require individual selection.

## Invoices

Route: `/billing/invoices`

- What: Find original statements, their current balances and correction history.
- Use: Open an invoice to view its details or reprint its original. Use Create invoices for the next billing cycle.
- Business effect: Reprinting changes no debt, cash, revenue or aging. Current balances can differ from the original after later payments and corrections.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Finalized originals stay locked. Only admins and super admins can issue credit memos, Void and rebill or bounced-check corrections, with a reason.

## Invoice details and Void and rebill

Route: `/billing/invoices/:invoiceId`

- What: See the original invoice, work, payments, carried balance and linked corrections.
- Use: Use a credit memo for a post-issue discount or overcharge. Use Void and rebill to replace the invoice’s new charges.
- Business effect: Void and rebill keeps the original and issues a replacement with a new invoice number. It preserves payment history and handles excess as credit; moving funds between businesses must be explicit.
- Who: Managers and admins may read and reprint. Admins only: credit memos, Void and rebill and bounced-check corrections; super admins also qualify and no second approval is needed.
- Correcting mistakes: Finalized originals and replacement invoices are locked. Correct with linked documents and a reason; never edit the old invoice or count carried debt as a new charge.

## Credit memos

Route: `/billing/credit-memos`

- What: A credit memo lowers what a client owes on an invoice that was already sent, without changing the original invoice.
- Use: Correct an overcharge or give a discount after finalization. To replace the whole invoice, use Void and rebill instead.
- Business effect: It reduces the client’s balance and that invoice’s aging, and appears once on the next statement. Reports count it as a credit: lower billed revenue, not a payment or write-off. If already paid, the extra becomes client credit for the next bill or a refund.
- Who: Managers and admins may view. Only admins and super admins may issue or reverse a memo, acting alone with a reason.
- Correcting mistakes: A memo cannot be edited. Reverse a mistake with a linked document; the memo and original invoice remain preserved in the audit history.

## Quotes

Route: `/billing/quotes`

- What: Review proposed prices before billing a client.
- Use: This register is read-only. Review agreed services here, record actual work through Work entries and use Create invoices when ready to bill.
- Business effect: A quote is not an issued invoice, cash receipt or receivable and does not add billed revenue or aging. Changes remain part of the audit history.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Correct a quote before relying on it. Editing a quote does not alter a separate finalized invoice; an admin must correct that invoice explicitly.

## Recurring plans

Route: `/billing/recurring`

- What: Set a client’s recurring fee, business and billing calendar.
- Use: Choose the amount, frequency and start date once. Review generated periods here or in Create invoices; use ordinary work entry for extra services.
- Business effect: Opening Create invoices prepares due fees even when scheduled jobs are off. Each period is generated once and becomes billed revenue only at finalization. Covered time and excess work remain separate.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Plan edits affect future unprepared periods. Edit or skip ready periods with a reason; issued periods stay locked. Older excluded periods require explicit catch-up confirmation.

## Receive payment

Route: `/payments/receive`

- What: Record one cash or check payment and apply it across a client’s open invoices.
- Use: Select the correct client and our business, then review oldest-first amounts. Explain a different allocation. Use a credit memo for a discount, not a payment.
- Business effect: Applications reduce original invoice balances and aging. Any remainder becomes held client credit for that business, used on a later bill or explicitly refunded. Cash is recorded once; there is no bank connection.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Review before recording and refresh stale balances. Only admins can correct or cancel an unissued receipt or handle a whole bounced check; finalized applications stay locked and every correction is audited.

## Payment receipts

Route: `/payments/receipts`

- What: Find received payments and their invoice applications or remaining credit.
- Use: Open a receipt to trace a check across invoices. Use Receive payment to enter new money; use the legacy register for older payment records.
- Business effect: A receipt records cash once. Applying or moving its credit does not create another receipt or billed revenue. Original debt keeps its age.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Only admins and super admins correct allocations, cancel eligible entry mistakes or flag and reverse a complete bounced check, with a reason. Issued history cannot be erased.

## Receipt details

Route: `/payments/receipts/:receiptId`

- What: Trace one payment, its invoice applications, remaining credit and correction history.
- Use: Use this page to review allocations or investigate a returned check. A historical receipt points to its original payment or retainer workflow.
- Business effect: A whole bounced-check reversal restores all its applications at their original ages and removes remaining credit. Refunds or consumed funds may block reversal; no partial bounce is allowed.
- Who: Managers and admins may view these records. Only admins and super admins may apply adjustments, acting alone with a reason.
- Correcting mistakes: Unissued applications can be corrected without changing cash received. Issued applications stay locked. After an allowed reversal, an admin chooses statement revisions or the next statement; all earlier evidence remains.

## Payment imports

Route: `/payments/imports`

- What: Review extracted payment information before recording it in the ledger.
- Use: Check the client, our business, amount, reference and invoice against the source image. Use Receive payment for a manual check covering multiple invoices.
- Business effect: A pending import is not cash posted to the account. Accepting it records the payment once and applies the supported invoice or retainer effect, with audit history.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Fix pending details before accepting. Repeated acceptance must not post twice; already posted money uses the authorized payment correction workflow.

## Client credits

Route: `/payments/credits`

- What: See unused receipt money and credits created by issued statements or correction documents.
- Use: Select the client and business to review available credit. Use Retainers & deposits for separately recorded retainers.
- Business effect: Held receipt credit does not reduce invoice debt until applied. Refunding it reduces funds held; refunding issued statement credit brings its negative billed balance toward zero. Credit itself is not new cash.
- Who: Managers and admins may view these records. Only admins and super admins may apply adjustments, acting alone with a reason.
- Correcting mistakes: Admins record actual money returned with date, method, reference and reason. Refunds are permanent journal entries; used or exhausted credit cannot be refunded again.

## Retainers and deposits

Route: `/payments/retainers`

- What: Record deposits held for future work and inspect their remaining availability.
- Use: Use a retainer for funds specifically held this way. Use Receive payment for a check to allocate among invoices and Client credits for receipt overpayments.
- Business effect: A deposit records cash and available funds, not new billed revenue. Applications consume available funds once. Refunds and adjustments change availability without reducing invoice debt a second time.
- Who: Managers and admins may record deposits. Only admins and super admins may refund or adjust them, acting alone with a reason.
- Correcting mistakes: Unissued receipts have guarded edit and delete controls. Sent originals and saved refund or adjustment events cannot be edited; record a permitted new event and retain the history.

## Refund history

Route: `/payments/refunds`

- What: Review documents for money returned from client credit.
- Use: Download a refund record or trace its source. Start a new refund from Client credits; use the client’s retainer tab for retainer refunds.
- Business effect: Refunds reduce available credit and record cash returned. They are not new charges, payments received or write-offs. Their source and reason remain in the audit history.
- Who: Managers and admins may view these records. Only admins and super admins may apply adjustments, acting alone with a reason.
- Correcting mistakes: Posted refund documents are locked. Review the source and amount before recording; an admin must make any further correction through a supported new entry.

## Credit transfers

Route: `/payments/transfers`

- What: Move available credit between our businesses for the same client.
- Use: Use an explicit transfer when the client’s funds belong with another business. Do not change the original receipt’s business or use a transfer to record new cash.
- Business effect: Equal credit-out and credit-in entries preserve total funds. Transfers create no cash or revenue and keep the original source and both businesses in the audit record.
- Who: Managers and admins can view transfer history. Only admins and super admins may post a transfer, alone with a reason.
- Correcting mistakes: Transfers are recorded events, not editable replacements. Used, reserved or insufficient funds cannot be moved; correct with a new permitted transfer and retain the original history.

## Accounts receivable

Route: `/receivables/aging`

- What: See what clients owe on issued invoices, grouped by the original age of the debt and our business.
- Use: Use the report for unpaid issued balances. Use WIP / Unbilled for work not yet invoiced, and Advanced to reproduce an earlier report.
- Business effect: Carrying debt onto a later statement never restarts its age. Issued credits and held receipt credit are shown separately. Historical estimates and unknown ages remain identified; reading the report changes nothing.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Fix the underlying payment, work or invoice through its proper workflow, then refresh. Only admins apply adjustments; a report cannot edit locked invoices or erase audit history.

## Write-offs

Route: `/receivables/write-offs`

- What: Record an amount the firm decides not to collect or an allowed concession on unissued work.
- Use: Choose the correct client, our business and invoice or work. Use a payment for money received, a credit memo for an issued overcharge, and a refund for money returned.
- Business effect: A write-off reduces an invoice’s amount due or, for unbilled work, the next statement, while unbilled-work reports still show the full work value. It is reported separately from cash and credit memos and leaves its reason and actor in the audit record.
- Who: Managers and admins may view these records. Only admins and super admins may apply adjustments, acting alone with a reason.
- Correcting mistakes: Only admins and super admins may create, edit or delete eligible write-offs. Sent write-offs stay locked; use a supported correction rather than changing issued evidence.

## Billing performance

Route: `/reports/billing-performance`

- What: Compare work entered, unbilled work, issued revenue, applied receipts and margin.
- Use: Choose matching dates and businesses. Use AR for unpaid invoice ages; use the cash figures when asking how much money was received or returned.
- Business effect: Billed revenue counts finalized new charges less pre-bill concessions, credit memos and voids, without counting balance forward twice. Margin uses captured staff costs; estimated or unknown costs are labeled. The Reconciliation panel ties cash received, less reversals and returns, to applied receipts through the change in unused retainer cash and unapplied cash; Difference should read $0.00; any nonzero difference is highlighted for review, even one small enough to round to $0.00. Open retainer balance is the whole balance at the As of date, not the change in the period.
- Who: Super admins can use these reports. Opening or exporting a report does not change the ledger.
- Correcting mistakes: Changing filters changes only the report. Correct source records through their workflow; sent records require an admin correction and historical cost evidence is not overwritten by today’s rate.

## Client Work Report

Route: `/reports/client-work`

- What: Review hours, work value, write-offs and billed amounts by client and in total.
- Use: Search for one or more clients, choose a business and dates, then select Run. Dates default to the previous calendar year. This browser remembers your client selection for this account.
- Business effect: Hours include written-off time. Unposted tracker hours appear separately. CSV and PDF downloads use the same reporting cutoff as the displayed results for your tax records.
- Who: Super admins can use these reports. Opening or exporting a report does not change the ledger.
- Correcting mistakes: Check the selected clients, dates and business. Correct source records through their usual workflow and run the report again.

## Client rates

Route: `/reports/client-rates`

- What: Compare client work, issued billing and effective rates.
- Use: Use the same period and business when comparing clients. Use Billing performance for the full revenue, receipt and margin breakdown.
- Business effect: Unbilled work is separate from issued revenue. Credit memos and voids reduce net billed amounts; missing cost or rate evidence is identified rather than guessed.
- Who: Super admins can use these reports. Opening or exporting a report does not change the ledger.
- Correcting mistakes: Filters and exports are read-only. Correct source work before issue or use an admin correction for a finalized invoice; refreshing reflects those recorded events.

## Time allocation

Route: `/reports/time-allocation`

- What: Review where staff time went and what it cost across work types, staff, clients, months and businesses, whether or not the time is billed.
- Use: Choose one business or All businesses, and a year. The effort section counts tracked time except for clients removed by the client filter, which by default hides the firm’s own related entities: total hours = billable + non-billable + unposted hours. Billable and non-billable follow the billable choice saved on each posted entry; unposted hours are tracker time not yet posted, so it has no billable choice yet. Tracker time posted as a flat charge counts once; other charges have no hours. The breakdowns by work type, staff, client and month split the same hours and cost, so each adds up to the summary; click a column to sort, and the month view includes unposted time. Staff or clients who share a name show their ID, and tracker time with no matched employee is listed under its recorded name, marked “unmatched tracker name”. Top clients by hours lists up to ten clients with the most time (unassigned tracker work is left out); Top work types by labor cost lists up to ten work types with the highest known cost. For a business that never bills by time, such as Kimmel Financial Advisors, the effort section is the useful view. The posted work and billing figures below it keep their meaning; use billed-revenue reports to assess issued fees.
- Business effect: Labor cost is actual time at the cost rate recorded with the work when it was entered, rounded to cents per entry; today’s staff rate is never used. Cost is marked Estimated when some of it comes from a historical rate or from hours without actual minutes. If any cost is unknown, the total or the row shows Unknown, and Known labor cost still shows the priced part, marked “incl. estimated” when some of it is estimated. Total hours are rounded once to hundredths, so the same slice can differ by 0.01 between breakdowns. Worked-for business attribution describes effort and does not move historical client balances; rounding up to each business’s billing increment (six minutes by default) is a separate calculation.
- Who: Super admins can use these reports. Opening or exporting a report does not change the ledger.
- Correcting mistakes: Correct eligible source time with a reason. Finalized records and captured history remain protected; changing a staff rate does not reprice old labor cost.

## WIP / Unbilled

Route: `/reports/wip-aging`

- What: Find billable work that has not yet been finalized on an invoice.
- Use: Use this to prepare billing and investigate older unbilled work. Use Accounts receivable for already issued debt.
- Business effect: Unbilled work is not billed revenue or cash. Historical cutoffs show what was unbilled at that time; held work is distinguished from work ready to bill.
- Who: Super admins can use these reports. Opening or exporting a report does not change the ledger.
- Correcting mistakes: Correct or release eligible work through Work review and bill through Create invoices. This report cannot change issued records or bypass required business assignments.

## Job budgets

Route: `/reports/job-budgets`

- What: Compare job expectations with recorded work and billing.
- Use: Use consistent dates, client and business selections to spot work needing review. Use the job or work page to change eligible inputs.
- Business effect: Budget analysis is read-only; it does not create debt, cash or adjustments. Issued revenue and captured cost evidence remain separate from entered work.
- Who: Super admins can use these reports. Opening or exporting a report does not change the ledger.
- Correcting mistakes: Correct the job or unissued work at its source. An admin correction is required for issued charges; report filters never rewrite them.

## Tax season capacity

Route: `/reports/tax-capacity`

- What: Review staff workload and tax-season service capacity.
- Use: Use recorded effort and consistent reporting dates for planning. Use Account users to maintain authorized staff settings.
- Business effect: Planning views create no charge, cash or receivable. Covered time and actual effort remain visible; historical cost estimates are identified.
- Who: Super admins can use these reports. Opening or exporting a report does not change the ledger.
- Correcting mistakes: Correct source time or future staff settings through the relevant page. Planning changes cannot edit sent invoices or rewrite prior cost evidence.

## Account audit

Route: `/reports/account-audit`

- What: Reconcile balances, unbilled work and available funds across clients and businesses.
- Use: Run a reconciliation when investigating a difference. Choose Explain on a row to open that client’s Explain this account tab, in the business selected here, for the statement-by-statement story and suggested fixes; an Explain fix that sends you here opens the list searched to that client in that business, with Hide $0 app balance off so the client is listed even at a $0 balance. Use the client’s Audit record for the deterministic change history and immutable evidence documents.
- Business effect: The audit compares next-statement and issued-balance calculations without adding duplicate debt. It creates review evidence, not a payment, invoice or adjustment. Full audits run in the background.
- Who: Super admins can use these reports. Opening or exporting a report does not change the ledger.
- Correcting mistakes: Investigate findings and correct underlying records through authorized workflows. An audit is not permission to edit sent records or apply non-admin adjustments.

## Upload time tracker

Route: `/time-tracking/upload`

- What: Submit a completed spreadsheet of staff work for validation and processing.
- Use: Use the current template and confirm its owner and dates. When a file is refused, every row to fix is listed at once, grouped by problem, so you can correct the whole file in one pass; use Your trackers to follow progress.
- Business effect: Accepted rows can become work for billing after matching and business review. Personal or non-work time (for example a haircut or lunch) is rejected: remove it from your tracker. A description that is too vague is rejected or noted with a suggested wording. Time is billed rounded up to the business’s billing increment (six minutes by default) and retains actual effort and initial cost evidence. Duplicate review prevents accidental reposting.
- Who: Signed-in staff can upload within their permitted ownership scope; managers and admins have the supported staff-management options.
- Correcting mistakes: Validation failures do not authorize guessing a client or business. Rewrite vague rows with what was done and for which return or engagement, delete personal time, then upload again. When the upload succeeds with notes, nothing was blocked; tidy those rows for next time. Sent work stays locked and needs an admin correction.

## Your trackers

Route: `/time-tracking/history`

- What: Follow your uploaded files and their validation or processing results.
- Use: Check status and errors before trying an upload again. Use Upload time tracker for a corrected file and Work review for authorized matching corrections.
- Business effect: Viewing or downloading history changes no balance. Only accepted posted work can affect billing; the uploaded source remains evidence.
- Who: Signed-in staff see their permitted tracker history; broader staff review belongs in Employee trackers.
- Correcting mistakes: Use the error explanation to correct the source. Do not re-enter already posted work to clear a status; finalized work requires an admin correction.

## Employee trackers

Route: `/time-tracking/trackingAdministration`

- What: Review staff tracker submissions, status and imported time.
- Use: Use this for staff-wide tracker follow-up. Use Work review for client, job and billing corrections; employees use Your trackers for their own files.
- Business effect: Tracker status is not a payment or invoice. Accepted work may feed billing; uploads, review decisions and processing retain audit evidence.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Resolve validation or held-work problems at their source. Do not delete or rewrite sent work; use the supported admin correction workflow.

## Business settings

Route: `/settings/entities`

- What: Manage our billing businesses, legal names, invoice details, tracker aliases, whether work types without a Billable rule are billed, and the default job type for tracker work.
- Use: Add a real firm business or maintain an existing one. Client companies belong in Clients, not in this list. Turn off “Bill work types that aren’t checked” for a business that bills only the work types checked Billable on Work descriptions. Set a Default job type so tracker work for a client with no job of this business creates that job instead of waiting in Work review.
- Business effect: Each business keeps its own balances, credit and invoice numbering. Old issued letterheads stay frozen. Changing a tracker alias does not automatically move old money. The billable setting affects new work only; explicit not-billable rules always apply. The default job type is used only when the client has no job of this business at all; existing jobs are used first, and only active job types not owned by another business can be chosen.
- Who: Admins and super admins manage businesses. Any admin may act alone; financial transfers, reassignments, the billable setting and the default job type require a reason.
- Correcting mistakes: Keep at least one active default business. Deactivate a referenced business instead of erasing its history; use explicit unissued-work moves or correction documents for mistaken financial assignments. Switch the billable setting back with a new reason; existing lines are not changed.

## Opening balances

Route: `/settings/entities/cutover`

- What: Review the initial business assignment of existing balances and funds.
- Use: Use only for a reviewed cutover or permitted amendment. Use normal billing and payment pages for current activity.
- Business effect: Pre-cutover open debt, unbilled work, pending adjustments and credits stay together in the default business unless explicitly reassigned. Other businesses start at zero; tracker attribution alone moves no money.
- Who: Admins and super admins review and apply eligible opening assignments with a reason.
- Correcting mistakes: Applied manifests and original records remain immutable. Stale or incompatible changes are refused; correct through a supported amendment before activity blocks it.

## Account settings

Route: `/settings/account`

- What: Maintain the firm account’s contact and general settings.
- Use: Use Billing businesses for each issuing company’s details and Account users for staff permissions.
- Business effect: General settings do not post cash or change client balances. Issued invoices retain their original saved details; account changes are audited.
- Who: Admins and super admins can edit account settings.
- Correcting mistakes: Review before saving and correct eligible settings here. Renaming the firm does not erase its storage ownership, issued documents or audit history.

## Account users

Route: `/settings/users`

- What: Manage staff access, identities and rates.
- Use: Choose the least access needed for the job. Admin and super admin are the only roles allowed to apply financial adjustments.
- Business effect: New staff cost rates apply to future recorded work; old captured costs and issued revenue stay unchanged. Access and rate changes are audited.
- Who: Super admins manage account users. A manager role does not grant adjustment authority.
- Correcting mistakes: Correct future settings here. Users referenced by history have guarded deletion; do not erase financial evidence to remove a staff member.

## Automations

Route: `/settings/automations`

- What: Choose supported account reminders and scheduled workflow preferences.
- Use: Maintain recipients and timing preferences here. Use recurring plans for client billing schedules.
- Business effect: Account preferences cannot override the server’s email and scheduler switches. This local sandbox suppresses real email and scheduled jobs. Due recurring charges still prepare when Create invoices opens.
- Who: Admins and super admins manage these account preferences.
- Correcting mistakes: Review recipient choices before saving. Turning a preference off does not undo previously recorded work or an already sent message; changes are audited.

## AI accuracy

Route: `/settings/ai-monitoring`

- What: See how accurately tracker rows are matched and posted automatically, and how the judge model and Bedrock are performing.
- Use: Choose a date range (up to 92 days, default 30) and optionally one business. Read the auto-post rate, the correction rate among auto-posted rows, the judge disagreement rate, Bedrock errors and cost; select a number in the daily table to list the row IDs and reason codes behind it, then look those rows up in Work review (it cannot open a specific row yet). While a new date range or business loads, the previous numbers are hidden so a count and its rows always describe the same filter. Client names are never sent to cloud AI (Bedrock), and “Blocked by the name guard” counts calls stopped because a known client or staff name was found in the prompt. On-prem calls run on the office server (Nemotron); an on-prem failure means the line went to human review.
- Business effect: Read-only: viewing changes no work, balance or setting. Cost shows unknown when Bedrock did not report a price. A row corrected in more than one field counts once. Daily latency figures cannot be combined, so p50/p95 show only for a single day or when the server reports them for the whole period. A rising correction or disagreement rate means more rows should be held for review.
- Who: Admins and super admins can view AI accuracy.
- Correcting mistakes: Correct individual rows in Work review. If the page says monitoring is not available yet, the server has not been updated; nothing is wrong with your data.

## Job categories

Route: `/settings/job-categories`

- What: Maintain the categories that group your service types, whether each is billable for a business, and which business may use its jobs.
- Use: Choose clear names that staff can recognize. Pick a business above the list to see and change its Billable boxes. Use the Business column to limit a category’s jobs to one business, or allow any business.
- Business effect: A category is a reference label, not debt, revenue or cash. A not-billable category makes new work on all its job types come in unbilled for that business. Rules never make other non-billable work billable. Changes are audited.
- Who: Managers, admins, super admins and the legacy owner role can use this page. Only admins and super admins change Billable boxes and the Business column, with a reason; managers can view them.
- Correcting mistakes: Edit eligible labels here. Clear rule returns a category to the inherited value. Rule changes affect new work only. Deletion is guarded when dependent jobs or work still use the category; sent evidence cannot be removed.

## Job types

Route: `/settings/job-types`

- What: Maintain reusable service types, their pricing defaults and whether each is billable for a business.
- Use: Use these when setting up client jobs. Record performed services through Work entries. Pick a business above the list to see and change its Billable boxes; a job type in a not-billable category shows which category blocks it.
- Business effect: Defaults guide new jobs and work; changing a type does not rewrite finalized charges or automatically create revenue. A not-billable job type makes new work on it come in unbilled for that business. Changes are audited.
- Who: Managers, admins, super admins and the legacy owner role can use this page. Only admins and super admins change Billable boxes, with a reason; managers can view them.
- Correcting mistakes: Correct eligible defaults and inspect dependent records before deletion. Clear rule returns a job type to the inherited value. Sent records stay locked and financial corrections are admin-only.

## Work descriptions

Route: `/settings/work-descriptions`

- What: Maintain reusable wording for work entries and whether each work type is billable for a business.
- Use: Use clear service descriptions so staff and clients can understand the work. Pick a business above the list to see and change its Billable boxes. Use Work entries to record actual services.
- Business effect: A description alone changes no balance or report total. A not-billable work type makes new work of that type come in unbilled for that business; an admin can still bill one line anyway with a reason. Updates are kept in audit history.
- Who: Managers, admins, super admins and the legacy owner role can use this page. Only admins and super admins change Billable boxes, with a reason; managers can view them.
- Correcting mistakes: Correct eligible wording here. Clear rule returns a work type to the inherited value; rule changes affect new work only. Removing a referenced item is guarded and does not authorize rewriting sent invoice evidence. To apply current rules to existing unbilled work, admins can choose Re-check unbilled work, preview the lines and enter a reason to mark eligible lines not billable. Jobs belonging to another business are listed for manual fixing.

## Tracker template

Route: `/settings/tracker-template`

- What: Maintain the spreadsheet template used for time uploads.
- Use: Use the supported workbook format and review the template before staff use it. Upload actual completed time on Upload time tracker.
- Business effect: Template changes affect future uploads, not existing work, invoices or cash. Validation protects the structure and account-specific information.
- Who: Super admins manage the shared tracker template.
- Correcting mistakes: Replace an incorrect template with a validated one. Existing accepted or issued work must be corrected through its own workflow; changing the template does not redo it.

## Tracker settings

Route: `/settings/tracker`

- What: Maintain staff and account choices used by time-tracker workflows.
- Use: Use this for tracker-specific settings. Use Account users for roles and cost rates, and Automations for reminder preferences.
- Business effect: Settings guide future processing and notifications; they do not themselves post debt or cash. Server email and scheduling switches still apply.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Correct eligible settings here and review affected held work separately. Existing uploads and sent records are not silently rewritten.

## Dashboard

Route: `/dashboard/app`

- What: Open the workspace and navigate to the task you need.
- Use: Choose Clients for a client’s records or the grouped navigation for billing, payments, reports and settings.
- Business effect: Navigation changes no balance, cash or audit history. Financial changes occur only through their permitted workflow.
- Who: Signed-in staff see destinations allowed by their role.
- Correcting mistakes: Return to the appropriate page to correct an entry. Finalized records remain locked and only admins can apply adjustments.

## Client statements

Route: `/clients/:customerId/statements`

- What: The client profile opens on Statements. Review issued statements and their balance history beneath the summary card.
- Use: Select a business in the card to update the balances and every tab. Hover over a tile for its calculation. Use Hide details or Show details for contact, billing and recurring information. Open a statement for line details and correction documents. Set the Statement from and To dates, then choose Download statement (PDF) for that business.
- Business effect: Original totals stay frozen. Payments and corrections change the current balance. Carry-forward does not reset aging. Records without a business belong to the default business.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Reprints change nothing. Admins correct sent invoices with linked documents. Use Edit client for contact changes.

## Client work

Route: `/clients/:customerId/work`

- What: Review time and charges recorded for this client.
- Use: Check the selected business and service details. Use Work entries to record new work or Work review for held imports.
- Business effect: Billable unissued work contributes to the next bill; it is not yet billed revenue. Covered time remains effort for cost reporting without duplicating the recurring fee.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Edit eligible unissued work. Finalized records stay locked; admins use invoice corrections and generated recurring work uses its period controls.

## Client jobs

Route: `/clients/:customerId/jobs`

- What: See this client’s jobs and service rates.
- Use: Choose the correct business and job for new work. Use the job catalog to maintain reusable service types.
- Business effect: Jobs guide work entry but do not themselves create debt, cash or billed revenue. Job and work changes are audited.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Edit eligible jobs; dependent work can prevent deletion. Changing a rate never rewrites a sent invoice.

## Client receipts

Route: `/clients/:customerId/receipts`

- What: Review this client’s received payments and their applications.
- Use: To record a check across invoices, use Receive payment on the Payments screens. Check the selected business before reviewing balances.
- Business effect: Cash is received once; invoice applications reduce the original debt, and unapplied excess stays as held credit for that business.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Only admins correct applications, cancel eligible unissued mistakes or process a whole bounced check with a reason. Finalized history stays locked.

## Client credits and retainers

Route: `/clients/:customerId/credits`

- What: Review held retainers and their refund or adjustment history.
- Use: Use View client credits for unused receipt money or statement credit. Record an actual refund only when money is being returned.
- Business effect: Retainer events change available funds, not invoice debt a second time. Applications, refunds and noncash adjustments remain distinct in reports and the audit history.
- Who: Managers and admins may view these records. Only admins and super admins may apply adjustments, acting alone with a reason.
- Correcting mistakes: Only admins and super admins may refund or adjust. Saved events cannot be edited; record a permitted new event and never remove funds already used.

## Explain this account

Route: `/clients/:customerId/explain`

- What: Read, in plain sentences, how every statement balance for this client came about and what looks wrong, with a button to the fix.
- Use: Choose the business in the summary card above the tabs. The timeline lists each issued statement oldest first: what was carried in, new work (and any late lines), payments, write-offs, credits and the balance after. The last line is now: unbilled work, held credit and the current balance, the figure Create invoices shows for the same work-through date. The default cutoff is the last day of the previous month. If Create invoices could not be read, the balance is Account audit’s figure, before held credit, and held credit is marked unavailable or incomplete. Problems are listed as cards, money first, then record history, then information; each gives the amount, says why and offers its fix. Nothing to fix appears only when both the explanation and the integrity flags loaded and neither found a problem. Print gives a copy without the buttons.
- Business effect: Explaining reads the ledger and changes nothing. Statement links open the invoice page. When several work lines are listed, you can open each one (an issued line opens locked to its statement, where an admin issues a credit memo or voids and rebills). Lines filed under the wrong tax year can be moved while unbilled; once issued they stay locked and the fix opens the client’s statements instead. For two same-day statements, compare their carried balances, new charges and prior corrections before choosing a correction. Unapplied payments open the client’s receipts with each payment listed. For a waiting draft or pending bill-day write-off, open Create invoices and select the business named on the card. View draft opens the referenced draft PDF. It never runs a business-wide re-check. An open integrity flag blocks finalize, CSV and sending a draft for this client in its business until it is fixed or acknowledged.
- Who: Managers, admins and super admins can use this tab; employees and the legacy owner role cannot. Fixes marked admin only, and acknowledging an integrity flag, are for admins and super admins; managers can still open the lines behind a tracker-link flag. The Account audit fix is for super admins.
- Correcting mistakes: Make each correction on the page its fix button opens, then come back and check the card has cleared. An admin can acknowledge an integrity flag with a reason of 3 to 500 characters; each flag shows its business and number, and the confirmation names them, so check you are clearing the right one. The flag opens again if the next check still fails.

## Client AI audit

Route: `/clients/:customerId/aiAudit`

- What: Review a reconciliation and explanatory findings for this client.
- Use: Use this to investigate discrepancies. Use Audit record for the deterministic record-by-record change history.
- Business effect: An audit reads balances and creates review evidence; it does not issue invoices, record cash or change the amount owed. Findings need review against the underlying records.
- Who: Super admins can use these reports. Opening or exporting a report does not change the ledger.
- Correcting mistakes: Correct source records through their supported workflows. An audit finding does not unlock a sent invoice or authorize a non-admin adjustment.

## Audit record

Route: `/clients/:customerId/auditRecord`

- What: Read who changed this client’s records, when and why, and create an immutable evidence document.
- Use: Use the timeline and verification tools to trace an entry. Choose a readable client record or the full evidence record when printing.
- Business effect: The append-only history links financial changes without posting additional debt, cash or revenue. Printed records preserve the evidence available when created.
- Who: Admins and super admins can view, verify and print the Audit record.
- Correcting mistakes: History and printed evidence cannot be edited or deleted. Correct the underlying record through an authorized new action; the original change remains visible.

## Edit client

Route: `/clients/:customerId/edit`

- What: Update contact and client configuration details.
- Use: Choose Edit client in the summary card or tabs. Contact details are shared and recurring settings use the selected business. Use Recurring plans for versioned recurring fees and dates.
- Business effect: Contact edits do not move money between businesses or rewrite issued letterheads. Changes are audited; recurring settings affect eligible future billing.
- Who: Managers, admins, super admins and the legacy owner role can use this page.
- Correcting mistakes: Correct eligible details and save once. Issued financial records remain locked, and removing a client with financial history is guarded.
