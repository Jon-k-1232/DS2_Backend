'use strict';
// Unit tests per issue detector, on dummy stub rows (no database, no real client data).
const logic = require('../../../src/endpoints/accountAudit/explain/explain-logic');
const explainService = require('../../../src/endpoints/accountAudit/explain/explain-service');
const queries = require('../../../src/endpoints/accountAudit/explain/explain-queries');
const { auditCustomerLedger } = require('../../../src/endpoints/accountAudit/account-audit-logic');
const auditSvc = require('../../../src/endpoints/accountAudit/account-audit-service');
const checks = require('../../../src/endpoints/accountAudit/integrity/integrity-checks');
const { buildStubDb } = require('../billingReview/_stubDb');

const line = o => ({
   transaction_id: 1, customer_id: 7, entity_id: 1, customer_invoice_id: null, is_transaction_billable: true,
   total_transaction: 100, quantity: 1, transaction_type: 'time', transaction_date: '2026-11-10', notes: '',
   customer_job_id: 50, job_entity_id: null, category_entity_id: null, job_label: '2025 Tax Return',
   rule_reasons: [], tracker_reasons: [], source_timesheet_entry_id: null, tracker_link_entry_ids: null, last_through: null, ...o
});
const statement = o => ({
   customer_invoice_id: 1, parent_invoice_id: null, customer_id: 7, entity_id: 1, invoice_number: 'INV-1',
   invoice_date: '2026-09-30', end_date: '2026-09-30', created_at_exact: '2026-09-30 10:00:00.000000',
   beginning_balance: 0, total_charges: 0, total_write_offs: 0, total_amount_due: 0, notes: '', has_issue: false, ...o
});

describe('explainer detectors', () => {
   describe('billed_not_billable_type', () => {
      it('flags issued billable lines whose type the rules now refuse, per client and business', () => {
         const issues = logic.detectBilledNotBillableType([
            line({ transaction_id: 1, customer_invoice_id: 10, rule_reasons: ['Job type: Payroll'] }),
            line({ transaction_id: 2, customer_invoice_id: 10 }),
            line({ transaction_id: 3, rule_reasons: ['Job type: Payroll'] }),
            line({ transaction_id: 4, customer_id: 8, customer_invoice_id: 11, total_transaction: 25, rule_reasons: ['Unlisted work'] })
         ]);
         expect(issues).to.have.length(2);
         const first = issues.find(i => i.customerId === 7);
         expect(first).to.include({ code: 'billed_not_billable_type', severity: 'money', amount: 100, stage: 'issued', affectsNextStatement: false });
         expect(first.refs).to.deep.equal([{ kind: 'transaction', id: 1 }]);
         expect(first.suggestedFix.action).to.equal('credit_memo');
         expect(first.suggestedFix.route).to.match(/^\/invoices\/corrections\?/);
         expect(first.explanation).to.include('Job type: Payroll');
      });
      it('uses the current job setting only for unbilled lines and keeps other reasons on billed lines', () => {
         const jobReason = 'Job: Payroll is not billable';
         const typeReason = 'Job type: Payroll';
         const lines = [
            line({ transaction_id: 1, customer_invoice_id: 10, rule_reasons: [jobReason] }),
            line({ transaction_id: 2, customer_invoice_id: 10, rule_reasons: [jobReason, typeReason] }),
            line({ transaction_id: 3, rule_reasons: [jobReason] })
         ];
         const [issued] = logic.detectBilledNotBillableType(lines);
         expect(issued.refs).to.deep.equal([{ kind: 'transaction', id: 2 }]);
         expect(issued.amount).to.equal(100);
         expect(issued.explanation).to.include(typeReason).and.not.include(jobReason);
         const [unbilled] = logic.detectUnbilledNotBillableType(lines);
         expect(unbilled.refs).to.deep.equal([{ kind: 'transaction', id: 3 }]);
         expect(unbilled.explanation).to.include(jobReason);
      });
      it('flags an issued line that only its tracker\'s named business refuses', () => {
         const [issue] = logic.detectBilledNotBillableType([
            line({ transaction_id: 6, customer_invoice_id: 10, total_transaction: 75, tracker_reasons: ['Tracker business Other Co: not billable there'] })
         ]);
         expect(issue).to.include({ code: 'billed_not_billable_type', amount: 75, stage: 'issued' });
         expect(issue.explanation).to.include('Tracker business Other Co');
      });
      it('ignores lines that were not billable to begin with', () => {
         expect(logic.detectBilledNotBillableType([line({ customer_invoice_id: 10, is_transaction_billable: false, rule_reasons: ['x'] })])).to.deep.equal([]);
      });
   });

   describe('unbilled_not_billable_type', () => {
      it('flags unbilled billable lines refused by the rules or by the tracker business, and nothing else', () => {
         const issues = logic.detectUnbilledNotBillableType([
            line({ transaction_id: 1, total_transaction: 40, rule_reasons: ['Job category: Internal'] }),
            line({ transaction_id: 2, total_transaction: 60, tracker_reasons: ['Tracker business Other Co: not billable there'] }),
            line({ transaction_id: 3, customer_invoice_id: 10, rule_reasons: ['x'] }),
            line({ transaction_id: 4, is_transaction_billable: false, rule_reasons: ['x'] }),
            line({ transaction_id: 5 })
         ]);
         expect(issues).to.have.length(1);
         expect(issues[0]).to.include({ code: 'unbilled_not_billable_type', amount: 100, stage: 'unbilled', affectsNextStatement: true });
         expect(issues[0].refs.map(r => r.id)).to.deep.equal([1, 2]);
         expect(issues[0].suggestedFix.action).to.equal('recheck_not_billable');
         expect(issues[0].suggestedFix.label).to.match(/admin only/);
      });
   });

   describe('wrong_business_job', () => {
      it('splits unbilled (move the line) from issued (void and rebill)', () => {
         const issues = logic.detectWrongBusinessJob([
            line({ transaction_id: 1, job_entity_id: 2 }),
            line({ transaction_id: 2, customer_invoice_id: 10, category_entity_id: 2, total_transaction: 50 }),
            line({ transaction_id: 3, job_entity_id: 1 }),
            line({ transaction_id: 4, job_entity_id: null, category_entity_id: null }),
            line({ transaction_id: 5, customer_job_id: null, job_entity_id: 2 })
         ]);
         expect(issues).to.have.length(2);
         const unbilled = issues.find(i => i.stage === 'unbilled'), issued = issues.find(i => i.stage === 'issued');
         expect(unbilled.suggestedFix.action).to.equal('move_to_allowed_job');
         expect(unbilled.affectsNextStatement).to.equal(true);
         expect(unbilled.refs).to.deep.equal([{ kind: 'transaction', id: 1 }]);
         expect(issued.suggestedFix.action).to.equal('void_and_rebill');
         expect(issued.affectsNextStatement).to.equal(false);
         expect(issued.amount).to.equal(50);
      });
   });

   describe('admin-only fixes say so', () => {
      it('labels the credit memo and the void-and-rebill fixes Admin-only (both endpoints require Admin)', () => {
         const scope = { customerId: 7, entityId: 1 };
         expect(logic.FIX.creditMemo(scope).label).to.equal('Issue a credit memo for these lines (admin only)');
         expect(logic.FIX.voidRebill(scope, [1]).label).to.equal('Void the statement line and rebill it on an allowed job (admin only)');
         const [billed] = logic.detectBilledNotBillableType([line({ customer_invoice_id: 10, rule_reasons: ['Job type: Payroll'] })]);
         expect(billed.suggestedFix).to.include({ action: 'credit_memo', label: 'Issue a credit memo for these lines (admin only)' });
         const issued = logic.detectWrongBusinessJob([line({ customer_invoice_id: 10, job_entity_id: 2 })]).find(i => i.stage === 'issued');
         expect(issued.suggestedFix).to.include({ action: 'void_and_rebill', label: 'Void the statement line and rebill it on an allowed job (admin only)' });
      });
   });

   describe('wrong_year_job', () => {
      it('flags notes naming exactly one year that differs from the job year', () => {
         const issues = logic.detectWrongYearJob([
            line({ transaction_id: 1, notes: 'Prepare 2023 return', job_label: '2024 Tax Return' }),
            line({ transaction_id: 2, notes: 'Prepare 2024 return', job_label: '2024 Tax Return' }),
            line({ transaction_id: 3, notes: 'Compare 2023 and 2024 returns', job_label: '2024 Tax Return' }),
            line({ transaction_id: 4, notes: 'Prepare 2023 return', job_label: 'Monthly bookkeeping' }),
            line({ transaction_id: 5, notes: 'Prepare 2022 return', job_label: '2024 Tax Return', customer_invoice_id: 10 })
         ]);
         expect(issues).to.have.length(2);
         const unbilled = issues.find(i => i.stage === 'unbilled'), issued = issues.find(i => i.stage === 'issued');
         expect(unbilled).to.include({ code: 'wrong_year_job', severity: 'money', affectsNextStatement: true });
         expect(unbilled.refs).to.deep.equal([{ kind: 'transaction', id: 1 }]);
         expect(unbilled.suggestedFix.action).to.equal('move_to_year_job');
         expect(issued).to.include({ severity: 'record', affectsNextStatement: false });
      });
   });

   describe('late_work', () => {
      it('flags unbilled work dated on or before the last work-through date', () => {
         const through = '2026-10-31';
         const issues = logic.detectLateWork([
            line({ transaction_id: 1, transaction_date: '2026-10-15', last_through: through, total_transaction: 80 }),
            line({ transaction_id: 2, transaction_date: '2026-10-31', last_through: through, total_transaction: 20 }),
            line({ transaction_id: 3, transaction_date: '2026-11-02', last_through: through }),
            line({ transaction_id: 4, transaction_date: '2026-10-01', last_through: through, customer_invoice_id: 9 }),
            line({ transaction_id: 5, transaction_date: '2026-10-01', last_through: null })
         ]);
         expect(issues).to.have.length(1);
         expect(issues[0]).to.include({ code: 'late_work', amount: 100, affectsNextStatement: true });
         expect(issues[0].refs.map(r => r.id)).to.deep.equal([1, 2]);
         expect(issues[0].suggestedFix.action).to.equal('include_or_write_off');
      });
   });

   describe('open_draft', () => {
      it('reports an open draft against its client and business', () => {
         const [issue] = logic.detectOpenDrafts([{ draft_id: 12, customer_id: 7, billing_entity_id: 1 }]);
         expect(issue).to.include({ code: 'open_draft', customerId: 7, entityId: 1, affectsNextStatement: true });
         expect(issue.refs).to.deep.equal([{ kind: 'draft', id: 12 }]);
      });
   });

   describe('billday_writeoff_double_credit', () => {
      // Shown mode: statement 1 netted the bill-day write-off (-50), statement 2 credited it again.
      const first = statement({ customer_invoice_id: 1, invoice_number: 'INV-1', total_write_offs: 50 });
      const second = statement({ customer_invoice_id: 2, invoice_number: 'INV-2', invoice_date: '2026-10-31', created_at_exact: '2026-10-31 10:00:00.000000', total_write_offs: 50 });
      const billDay = o => ({ writeoff_id: 9, customer_id: 7, entity_id: 1, writeoff_date: '2026-09-30', writeoff_amount: -50, created_at_exact: '2026-09-30 09:00:00.000000', ...o });

      it('finds a bill-day write-off credited again on the next statement', () => {
         const issues = logic.detectBilldayWriteoffDoubleCredit({ statements: [second, first], writeoffs: [billDay()] });
         expect(issues).to.have.length(1);
         expect(issues[0]).to.include({ code: 'billday_writeoff_double_credit', severity: 'money', amount: 50, stage: 'issued' });
         expect(issues[0].refs).to.deep.equal([{ kind: 'writeoff', id: 9 }, { kind: 'invoice', id: 2 }]);
         expect(issues[0].suggestedFix.action).to.equal('accountant_review');
      });
      it('does not flag when the next statement did not repeat the credit', () => {
         expect(logic.detectBilldayWriteoffDoubleCredit({ statements: [first, { ...second, total_write_offs: 0 }], writeoffs: [billDay()] })).to.deep.equal([]);
      });
      it('does not flag a write-off credited only once: the next statement carries just what was entered after the first', () => {
         const later = billDay({ writeoff_id: 10, writeoff_amount: -50, writeoff_date: '2026-10-05', created_at_exact: '2026-10-05 09:00:00.000000' });
         expect(logic.detectBilldayWriteoffDoubleCredit({ statements: [first, second], writeoffs: [billDay(), later] })).to.deep.equal([]);
         // ...but a credit of 100 on the next statement is 50 more than the 50 entered since, so the bill-day credit was repeated.
         expect(logic.detectBilldayWriteoffDoubleCredit({ statements: [first, { ...second, total_write_offs: 100 }], writeoffs: [billDay(), later] })).to.have.length(1);
      });
      it('does not flag when the first statement never credited the write-off', () => {
         expect(logic.detectBilldayWriteoffDoubleCredit({ statements: [{ ...first, total_write_offs: 0 }, second], writeoffs: [billDay()] })).to.deep.equal([]);
      });
      it('does not flag a write-off entered after the statement was created', () => {
         expect(logic.detectBilldayWriteoffDoubleCredit({ statements: [first, second], writeoffs: [billDay({ created_at_exact: '2026-09-30 10:30:00.000000' })] })).to.deep.equal([]);
      });
      it('uses the creation day, not the write-off date: a backdated entry made on the bill day counts, one made the day before does not', () => {
         expect(logic.detectBilldayWriteoffDoubleCredit({ statements: [first, second], writeoffs: [billDay({ writeoff_date: '2026-09-02' })] })).to.have.length(1);
         expect(logic.detectBilldayWriteoffDoubleCredit({ statements: [first, second], writeoffs: [billDay({ created_at_exact: '2026-09-29 15:00:00.000000' })] })).to.deep.equal([]);
      });
      it('sees a credit folded into the job charges (hidden mode): lines minus charges is the credit', () => {
         // Statement 1: lines $100, charges $90 (the -$10 job credit folded in); statement 2 repeats it.
         const hiddenFirst = statement({ customer_invoice_id: 1, total_charges: 90, total_write_offs: 0, stamped_lines_total: 100 });
         const hiddenSecond = statement({ customer_invoice_id: 2, invoice_number: 'INV-2', invoice_date: '2026-10-31', created_at_exact: '2026-10-31 10:00:00.000000',
            total_charges: 90, total_write_offs: 0, stamped_lines_total: 100 });
         const [issue] = logic.detectBilldayWriteoffDoubleCredit({ statements: [hiddenFirst, hiddenSecond], writeoffs: [billDay({ writeoff_amount: -10 })] });
         expect(issue).to.include({ code: 'billday_writeoff_double_credit', amount: 10, stage: 'issued' });
         // A second statement whose charges equal its lines credited nothing.
         expect(logic.detectBilldayWriteoffDoubleCredit({ statements: [hiddenFirst, { ...hiddenSecond, total_charges: 100 }], writeoffs: [billDay({ writeoff_amount: -10 })] })).to.deep.equal([]);
      });
      it('reports the newest statement as pending, counted in the pre-bill checks only for a legacy gate', () => {
         const [calm] = logic.detectBilldayWriteoffDoubleCredit({ statements: [first], writeoffs: [billDay()] });
         expect(calm).to.include({ stage: 'pending', severity: 'info', affectsNextStatement: false });
         const [legacy] = logic.detectBilldayWriteoffDoubleCredit({ statements: [first], writeoffs: [billDay()], legacyGate: true });
         expect(legacy).to.include({ stage: 'pending', severity: 'money', affectsNextStatement: true });
      });
   });

   describe('mistagged_payment', () => {
      // The writer's real closing marker is `[absorbed_by:INV-2@2026-06-01]`; legacy chains carry none.
      const root = o => ({ customer_invoice_id: 1, parent_invoice_id: null, customer_id: 7, entity_id: 1, invoice_number: 'INV-1', invoice_date: '2026-05-01',
         notes: '[absorbed_by:INV-2@2026-06-01]', created_at_exact: '2026-05-01 10:00:00.000000', ...o });
      const absorber = { customer_invoice_id: 2, parent_invoice_id: null, customer_id: 7, entity_id: 1, invoice_number: 'INV-2', invoice_date: '2026-06-01', notes: '', created_at_exact: '2026-06-01 10:00:00.000000' };
      const payment = o => ({ payment_id: 5, customer_id: 7, entity_id: 1, customer_invoice_id: 1, payment_amount: -300, note: null, created_at_exact: '2026-06-15 10:00:00.000000', ...o });

      it('flags a payment posted to an older chain after a newer statement absorbed it (the writer\'s actual marker)', () => {
         const issues = logic.detectMistaggedPayments({ invoices: [root(), absorber], payments: [payment()] });
         expect(issues).to.have.length(1);
         expect(issues[0]).to.include({ code: 'mistagged_payment', severity: 'money', amount: 300 });
         expect(issues[0].refs).to.deep.equal([{ kind: 'payment', id: 5 }]);
         expect(issues[0].suggestedFix.action).to.equal('repair_script');
         expect(issues[0].suggestedFix.route).to.equal(null);
         expect(issues[0].suggestedFix.label).to.match(/accountant/i);
      });
      it('flags a legacy chain that carries no marker at all', () => {
         expect(logic.detectMistaggedPayments({ invoices: [root({ notes: '' }), absorber], payments: [payment()] })).to.have.length(1);
         expect(logic.detectMistaggedPayments({ invoices: [root({ notes: null }), absorber], payments: [payment()] })).to.have.length(1);
      });
      it('resolves a payment tagged to a child snapshot to its chain root', () => {
         const child = { customer_invoice_id: 3, parent_invoice_id: 1, customer_id: 7, entity_id: 1, invoice_number: 'INV-1', invoice_date: '2026-05-01', notes: '', created_at_exact: '2026-05-10 10:00:00.000000' };
         expect(logic.detectMistaggedPayments({ invoices: [root(), child, absorber], payments: [payment({ customer_invoice_id: 3 })] })).to.have.length(1);
      });
      it('ignores a payment made before the absorbing statement existed (healthy history)', () => {
         expect(logic.detectMistaggedPayments({ invoices: [root(), absorber], payments: [payment({ created_at_exact: '2026-05-20 10:00:00.000000' })] })).to.deep.equal([]);
      });
      it('ignores a payment the repair script already reconciled, payments on the live chain and other businesses', () => {
         expect(logic.detectMistaggedPayments({ invoices: [root(), absorber], payments: [payment({ note: 'x [reconciled to INV-2; was tagged to INV-1]' })] })).to.deep.equal([]);
         expect(logic.detectMistaggedPayments({ invoices: [root(), absorber], payments: [payment({ customer_invoice_id: 2 })] })).to.deep.equal([]);
         expect(logic.detectMistaggedPayments({ invoices: [root(), { ...absorber, entity_id: 2 }], payments: [payment()] })).to.deep.equal([]);
         expect(logic.detectMistaggedPayments({ invoices: [root(), absorber], payments: [payment({ payment_amount: 0 })] })).to.deep.equal([]);
      });
      it('also reports a reversal posted to an absorbed chain, for accountant review (the repair script never applies reversals)', () => {
         const issues = logic.detectMistaggedPayments({ invoices: [root(), absorber], payments: [payment({ payment_id: 6, payment_amount: 300, note: 'memo [reversal of payment #5]' })] });
         expect(issues).to.have.length(1);
         expect(issues[0]).to.include({ code: 'mistagged_payment', severity: 'money', amount: 300, stage: 'issued' });
         expect(issues[0].title).to.match(/reversal/);
         // A reversal ADDS to what is owed: billing never saw it, so the client may owe more than shown.
         expect(issues[0].explanation).to.match(/owe \$300\.00 more/);
         expect(issues[0].refs).to.deep.equal([{ kind: 'payment', id: 6 }]);
         expect(issues[0].suggestedFix.action).to.equal('accountant_review');
         expect(issues[0].suggestedFix.route).to.match(/^\/invoices\/corrections\?/);
         // A reversal made before the absorbing statement existed is healthy history, like a receipt.
         expect(logic.detectMistaggedPayments({ invoices: [root(), absorber], payments: [payment({ payment_amount: 300, created_at_exact: '2026-05-20 10:00:00.000000' })] })).to.deep.equal([]);
      });
      it('keeps receipts and reversals on separate cards: receipts go to the script, reversals to review', () => {
         const issues = logic.detectMistaggedPayments({ invoices: [root(), absorber], payments: [payment(), payment({ payment_id: 6, payment_amount: 40 })] });
         expect(issues.map(i => [i.suggestedFix.action, i.amount])).to.deep.equal([['repair_script', 300], ['accountant_review', 40]]);
      });
   });

   describe('statement arithmetic: truncated_legacy_lines, statement_lines_mismatch, statement_gap_unexplained', () => {
      const billed = (id, total, extra = {}) => line({ transaction_id: id, customer_invoice_id: 1, total_transaction: total, ...extra });
      const twoLines = [billed(1, 100), billed(2, 300)];
      const legacy = o => statement({ stamped_line_count: 2, stamped_lines_total: 400, ...o });
      const current = o => statement({ has_issue: true, is_replacement: false, stamped_line_count: 1, stamped_lines_total: 100, frozen_lines_total: 100, folded_writeoffs: 0, total_charges: 100, ...o });
      const kinds = input => logic.statementGaps(input).map(g => g.kind);

      describe('statements issued by the current code (frozen issue lines)', () => {
         it('balances when write-offs are SHOWN separately: they are not part of the charges', () => {
            expect(kinds({ statements: [current({ total_write_offs: -10 })], lines: [billed(1, 100)] })).to.deep.equal([]);
            expect(logic.detectStatementLinesMismatch({ statements: [current({ total_write_offs: -10 })], lines: [billed(1, 100)] })).to.deep.equal([]);
         });
         it('balances when a job write-off is FOLDED into the charges: charges = lines + folded credit', () => {
            const folded = current({ total_charges: 90, folded_writeoffs: -10, total_write_offs: 0 });
            expect(kinds({ statements: [folded], lines: [billed(1, 100)] })).to.deep.equal([]);
            const [issue] = logic.detectStatementLinesMismatch({ statements: [{ ...folded, total_charges: 100 }], lines: [billed(1, 100)] });
            expect(issue).to.include({ code: 'statement_lines_mismatch', severity: 'money', amount: 10 });
            expect(issue.refs).to.deep.equal([{ kind: 'invoice', id: 1 }]);
         });
         it('is a defect when the charges differ from the lines', () => {
            const [issue] = logic.detectStatementLinesMismatch({ statements: [current({ total_charges: 142.75 })], lines: [billed(1, 100)] });
            expect(issue).to.include({ code: 'statement_lines_mismatch', severity: 'money', amount: 42.75 });
            expect(logic.detectTruncatedLegacyLines({ statements: [current({ total_charges: 142.75 })], lines: [billed(1, 100)] })).to.deep.equal([]);
         });
         it('is a defect when the stamped lines no longer match the frozen issue lines', () => {
            expect(kinds({ statements: [current({ stamped_lines_total: 90 })], lines: [billed(1, 90)] })).to.deep.equal(['mismatch']);
         });
         it('balances a valid replacement invoice: correction lines carry the charges and nothing is stamped to it', () => {
            const replacement = current({ is_replacement: true, stamped_line_count: 0, stamped_lines_total: 0, frozen_lines_total: 150, total_charges: 150 });
            expect(kinds({ statements: [replacement], lines: [] })).to.deep.equal([]);
            expect(kinds({ statements: [{ ...replacement, total_charges: 140 }], lines: [] })).to.deep.equal(['mismatch']);
         });
         it('only a statement issued after the activation boundary can be a mismatch; an older priced issue stays visible as a gap to review', () => {
            const bad = { total_charges: 142.75 };
            expect(kinds({ statements: [current({ ...bad, after_activation: true })], lines: [billed(1, 100)] })).to.deep.equal(['mismatch']);
            expect(kinds({ statements: [current(bad)], lines: [billed(1, 100)] })).to.deep.equal(['mismatch']); // no boundary recorded: counts
            const older = current({ ...bad, after_activation: false });
            expect(kinds({ statements: [older], lines: [billed(1, 100)] })).to.deep.equal(['unexplained']);
            expect(logic.detectStatementLinesMismatch({ statements: [older], lines: [billed(1, 100)] })).to.deep.equal([]);
            const [visible] = logic.detectUnexplainedStatementGaps({ statements: [older], lines: [billed(1, 100)] });
            expect(visible).to.include({ code: 'statement_gap_unexplained', severity: 'record', amount: 42.75 });
            // A pre-activation statement that balances raises nothing at all.
            expect(kinds({ statements: [current({ after_activation: false })], lines: [billed(1, 100)] })).to.deep.equal([]);
         });
      });

      describe('historical statements (no frozen issue)', () => {
         it('explains a gap the old whole-dollar rounding can produce: under $1 per saved line', () => {
            const issues = logic.detectTruncatedLegacyLines({ statements: [legacy({ total_charges: 401.75 })], lines: twoLines });
            expect(issues).to.have.length(1);
            expect(issues[0]).to.include({ code: 'truncated_legacy_lines', severity: 'record', amount: 1.75 });
            expect(issues[0].suggestedFix.action).to.equal('none');
            expect(logic.detectStatementLinesMismatch({ statements: [legacy({ total_charges: 401.75 })], lines: twoLines })).to.deep.equal([]);
            expect(logic.detectUnexplainedStatementGaps({ statements: [legacy({ total_charges: 401.75 })], lines: twoLines })).to.deep.equal([]);
         });
         it('does NOT call a gap truncation when the saved lines cannot account for it: left for review', () => {
            const big = legacy({ total_charges: 442.75 }); // $42.75 from two lines is not rounding
            expect(logic.detectTruncatedLegacyLines({ statements: [big], lines: twoLines })).to.deep.equal([]);
            const [issue] = logic.detectUnexplainedStatementGaps({ statements: [big], lines: twoLines });
            expect(issue).to.include({ code: 'statement_gap_unexplained', severity: 'record', amount: 42.75 });
            expect(issue.suggestedFix.action).to.equal('accountant_review');
         });
         it('leaves a statement with charges but no saved lines for review, and a shortfall nothing explains', () => {
            expect(kinds({ statements: [legacy({ total_charges: 50, stamped_line_count: 0, stamped_lines_total: 0 })], lines: [] })).to.deep.equal(['unexplained']);
            expect(kinds({ statements: [legacy({ total_charges: 350 })], lines: twoLines })).to.deep.equal(['unexplained']);
         });
         it('accepts a shortfall that write-offs entered since the previous statement can explain (folded credit)', () => {
            const writeoffs = [{ writeoff_id: 4, customer_id: 7, entity_id: 1, writeoff_amount: -50, created_at_exact: '2026-09-20 09:00:00.000000' }];
            expect(kinds({ statements: [legacy({ total_charges: 350 })], lines: twoLines, writeoffs })).to.deep.equal(['folded']);
            expect(logic.detectUnexplainedStatementGaps({ statements: [legacy({ total_charges: 350 })], lines: twoLines, writeoffs })).to.deep.equal([]);
         });
         it('raises nothing for a statement that balances', () => {
            expect(kinds({ statements: [legacy({ total_charges: 400 })], lines: twoLines })).to.deep.equal([]);
         });
         it('needs saved-line evidence of whole-dollar flooring: $22.30 saved vs $22.80 charged is not truncation', () => {
            const odd = legacy({ total_charges: 22.80, stamped_line_count: 1, stamped_lines_total: 22.30 });
            expect(kinds({ statements: [odd], lines: [billed(1, 22.30)] })).to.deep.equal(['unexplained']);
            expect(logic.detectTruncatedLegacyLines({ statements: [odd], lines: [billed(1, 22.30)] })).to.deep.equal([]);
            expect(logic.detectUnexplainedStatementGaps({ statements: [odd], lines: [billed(1, 22.30)] })[0]).to.include({ amount: 0.5 });
            // The same gap over a whole-dollar saved line is what the old finalize produced.
            expect(kinds({ statements: [legacy({ total_charges: 22.80, stamped_line_count: 1, stamped_lines_total: 22 })], lines: [billed(1, 22)] })).to.deep.equal(['truncation']);
         });
         it('a one-cent shortfall with no write-offs is not a folded credit: $22.30 saved vs $22.29 charged is an unexplained gap', () => {
            const short = legacy({ total_charges: 22.29, stamped_line_count: 1, stamped_lines_total: 22.30 });
            expect(kinds({ statements: [short], lines: [billed(1, 22.30)] })).to.deep.equal(['unexplained']);
            const [issue] = logic.detectUnexplainedStatementGaps({ statements: [short], lines: [billed(1, 22.30)] });
            expect(issue).to.include({ code: 'statement_gap_unexplained', amount: 0.01 });
            // Eligible write-off evidence that covers it, to the cent, is what makes it folded; one cent short is not enough.
            const credit = amount => [{ writeoff_id: 4, customer_id: 7, entity_id: 1, writeoff_amount: amount, created_at_exact: '2026-09-20 09:00:00.000000' }];
            expect(kinds({ statements: [short], lines: [billed(1, 22.30)], writeoffs: credit(-0.01) })).to.deep.equal(['folded']);
            // $400 saved, $349.99 charged: a $50.01 shortfall. $50.01 of credit explains it; $50.00 does not.
            expect(kinds({ statements: [legacy({ total_charges: 349.99 })], lines: twoLines, writeoffs: credit(-50.01) })).to.deep.equal(['folded']);
            expect(kinds({ statements: [legacy({ total_charges: 349.99 })], lines: twoLines, writeoffs: credit(-50) })).to.deep.equal(['unexplained']);
            // A write-off entered after the statement could not have been folded into it.
            const later = [{ writeoff_id: 5, customer_id: 7, entity_id: 1, writeoff_amount: -0.01, created_at_exact: '2026-10-02 09:00:00.000000' }];
            expect(kinds({ statements: [short], lines: [billed(1, 22.30)], writeoffs: later })).to.deep.equal(['unexplained']);
         });
         it('holds each saved line to a strict $0.99 bound and uses the loader\'s count of non-whole-dollar lines', () => {
            // Two whole-dollar lines can lose at most $1.98; $2.00 is not rounding.
            expect(kinds({ statements: [legacy({ total_charges: 402 })], lines: twoLines })).to.deep.equal(['unexplained']);
            expect(kinds({ statements: [legacy({ total_charges: 401.98 })], lines: twoLines })).to.deep.equal(['truncation']);
            // Set-based rows carry stamped_fractional_count instead of the lines.
            expect(kinds({ statements: [legacy({ total_charges: 401.75, stamped_fractional_count: '1' })], lines: [] })).to.deep.equal(['unexplained']);
            expect(kinds({ statements: [legacy({ total_charges: 401.75, stamped_fractional_count: '0' })], lines: [] })).to.deep.equal(['truncation']);
            // Without either, nothing proves the lines were floored.
            expect(kinds({ statements: [legacy({ total_charges: 401.75 })], lines: [] })).to.deep.equal(['unexplained']);
         });
      });

      describe('statements issued at or after the activation boundary', () => {
         it('a post-activation statement with no frozen issue is a mismatch even when its arithmetic balances (missing evidence)', () => {
            const missing = legacy({ total_charges: 400, after_activation: true });
            expect(logic.statementGaps({ statements: [missing], lines: twoLines }).map(g => [g.kind, g.reason])).to.deep.equal([['mismatch', 'missing_issue']]);
            const [issue] = logic.detectStatementLinesMismatch({ statements: [missing], lines: twoLines });
            expect(issue).to.include({ code: 'statement_lines_mismatch', severity: 'money', amount: 0 });
            expect(issue.title).to.match(/without a record/);
            // ...and failed arithmetic too: never excused as truncation after the boundary.
            expect(kinds({ statements: [legacy({ total_charges: 401.75, after_activation: true })], lines: twoLines })).to.deep.equal(['mismatch']);
         });
         it('keeps a pre-activation statement historical and exempts a cutover source root (its issue is set aside on purpose)', () => {
            expect(kinds({ statements: [legacy({ total_charges: 400, after_activation: false })], lines: twoLines })).to.deep.equal([]);
            expect(kinds({ statements: [legacy({ total_charges: 401.75, after_activation: false })], lines: twoLines })).to.deep.equal(['truncation']);
            expect(kinds({ statements: [legacy({ total_charges: 400, after_activation: true, cutover_source: true })], lines: twoLines })).to.deep.equal([]);
         });

         it('a legacy statement with a NULL creation time is reviewable history, while a proven post-activation issuance opens a flag', () => {
            // What the loader returns with a known boundary: after_activation NULL for the undated statement (no created_at,
            // no frozen issue, no audited insert), true for one whose audited insert or issue time is after the boundary.
            const undated = legacy({ customer_invoice_id: 1, invoice_number: 'INV-1', created_at_exact: null, total_charges: 450, after_activation: null });
            const proven = legacy({ customer_invoice_id: 2, invoice_number: 'INV-2', invoice_date: '2026-11-20', created_at_exact: null, total_charges: 400,
               stamped_lines_total: 400, after_activation: true });
            const lines = [billed(1, 100), billed(2, 300), line({ transaction_id: 3, customer_invoice_id: 2, total_transaction: 400 })];
            const gaps = logic.statementGaps({ statements: [undated, proven], lines });
            expect(gaps.map(g => [g.statement.customer_invoice_id, g.kind, g.reason || null])).to.deep.equal([[1, 'unexplained', null], [2, 'mismatch', 'missing_issue']]);
            // Only the proven one fails the guard (and so refuses finalize); the undated one is shown for review.
            expect(checks.statementLinesFailure([undated, proven], lines)).to.deep.equal({ statements: [{ invoiceId: 2, number: 'INV-2', gap: 0, reason: 'missing_issue' }], count: 1 });
            const [review] = logic.detectUnexplainedStatementGaps({ statements: [undated], lines });
            expect(review).to.include({ code: 'statement_gap_unexplained', severity: 'record', amount: 50 });
            expect(review.explanation).to.include('creation time is not recorded').and.to.include('does not block billing');
            // An undated statement that balances raises nothing at all, even with no issue record.
            expect(kinds({ statements: [{ ...undated, total_charges: 400 }], lines })).to.deep.equal([]);
            // An undated statement with a priced issue is reviewed, not a mismatch.
            expect(kinds({ statements: [current({ total_charges: 142.75, after_activation: null })], lines: [billed(1, 100)] })).to.deep.equal(['unexplained']);
         });

         it('undated tracker work is not held to the tracker-source invariant; work proven after the boundary is', () => {
            const tracked = (id, after) => line({ transaction_id: id, after_branch: after, tracker_link_entry_ids: [500 + id], source_timesheet_entry_id: null });
            expect(checks.trackerSourceFailure([tracked(1, null), tracked(2, true), tracked(3, false)])).to.deep.equal({ transactionIds: [2], count: 1 });
         });

         it('dates a statement or line with no created_at from reliable evidence only: the frozen issue time or the audited insert', async () => {
            const calls = [];
            const db = { raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } };
            await queries.loadStatements(db, 9001, [7], { since: '2026-11-01 00:00:00' });
            await queries.loadLines(db, 9001, [7], { period: 'any', trackerSince: '2026-11-01 00:00:00' });
            const [stm, lns] = calls.map(c => c.sql);
            expect(stm).to.include('WHEN f.issued_at IS NOT NULL THEN f.issued_at >= b.since');
            expect(stm).to.include('SELECT true AS has_issue, s.issued_at'); // only a non-legacy issue row (FROZEN) dates it
            expect(stm).to.include("v.entity='customer_invoices' AND v.entity_id=i.customer_invoice_id::text AND v.action='insert'");
            expect(lns).to.include('JOIN public.audit_events v ON v.account_id=l.account_id AND v.entity_id=l.transaction_id::text');
            expect(lns).to.include("v.entity='customer_transactions' AND v.action='insert'");
            expect(stm).to.include('ELSE (SELECT bool_or(v.occurred_at >= b.since)');
            expect(lns).to.include('max(occurred_at) AS occurred_at');
            expect(lns).to.include('ELSE ins.occurred_at >= bs.since END');
            expect(calls[0].bindings[0]).to.equal('2026-11-01 00:00:00');
         });
      });

      describe('folded credit evidence and which comparison failed', () => {
         it('a write-off linked to a different invoice is not evidence of a folded job credit: $100 saved, $70 charged is a $30 unexplained gap', () => {
            const hundred = legacy({ total_charges: 70, stamped_line_count: 1, stamped_lines_total: 100 });
            const linked = [{ writeoff_id: 4, customer_id: 7, entity_id: 1, customer_invoice_id: 99, writeoff_amount: -30, created_at_exact: '2026-09-20 09:00:00.000000' }];
            expect(kinds({ statements: [hundred], lines: [billed(1, 100)], writeoffs: linked })).to.deep.equal(['unexplained']);
            const [issue] = logic.detectUnexplainedStatementGaps({ statements: [hundred], lines: [billed(1, 100)], writeoffs: linked });
            expect(issue).to.include({ code: 'statement_gap_unexplained', amount: 30 });
            // The same write-off with no invoice link, entered in the statement's window, is what the writer folds.
            const unlinked = [{ ...linked[0], customer_invoice_id: null }];
            expect(kinds({ statements: [hundred], lines: [billed(1, 100)], writeoffs: unlinked })).to.deep.equal(['folded']);
         });

         it('names the frozen and the stamped totals when the stamped lines drifted from the issue: $100 charged, $100 stamped, $80 frozen', () => {
            const drifted = current({ total_charges: 100, stamped_lines_total: 100, frozen_lines_total: 80 });
            const [gap] = logic.statementGaps({ statements: [drifted], lines: [billed(1, 100)] });
            expect(gap).to.include({ kind: 'mismatch', gap: 20, charges: 100, frozenTotal: 80, stampedTotal: 100 });
            expect(gap.failed).to.deep.equal(['frozen']);
            const [issue] = logic.detectStatementLinesMismatch({ statements: [drifted], lines: [billed(1, 100)] });
            expect(issue).to.include({ code: 'statement_lines_mismatch', amount: 20 });
            expect(issue.explanation).to.include('froze $80.00 of lines').and.to.include('now total $100.00');
            expect(issue.explanation).to.not.include('lines plus write-offs are also');
            expect(issue.title).to.match(/no longer match what was issued/);
            // A charges failure names the charges and what the lines add up to instead.
            const [charges] = logic.detectStatementLinesMismatch({ statements: [current({ total_charges: 142.75 })], lines: [billed(1, 100)] });
            expect(charges.explanation).to.include('Charges are $142.75 but its lines ($100.00) total $100.00');
            expect(charges.explanation).to.not.include('froze');
            // Before the boundary the same drift stays a record to review, still naming both figures.
            const [older] = logic.detectUnexplainedStatementGaps({ statements: [{ ...drifted, after_activation: false }], lines: [billed(1, 100)] });
            expect(older.explanation).to.include('froze $80.00 of lines').and.to.include('now total $100.00');
         });

         it('only a write-off with a known time strictly after the previous statement and at or before this one is folded-credit evidence', () => {
            // INV-1 balances; INV-2 saved $400 of lines but charged $350: a $50 shortfall.
            const first = legacy({ customer_invoice_id: 1, invoice_number: 'INV-1', total_charges: 400 });
            const second = legacy({ customer_invoice_id: 2, invoice_number: 'INV-2', invoice_date: '2026-10-31', created_at_exact: '2026-10-31 10:00:00.000000', total_charges: 350 });
            const credit = created => [{ writeoff_id: 4, customer_id: 7, entity_id: 1, customer_invoice_id: null, writeoff_amount: -50, created_at_exact: created }];
            const gapOf = writeoffs => logic.statementGaps({ statements: [first, second], lines: [], writeoffs }).map(g => [g.statement.invoice_number, g.kind]);
            // An undated write-off proves nothing: the shortfall stays an unexplained issue.
            expect(gapOf(credit(null))).to.deep.equal([['INV-2', 'unexplained']]);
            expect(logic.detectUnexplainedStatementGaps({ statements: [first, second], lines: [], writeoffs: credit(null) })[0]).to.include({ code: 'statement_gap_unexplained', amount: 50 });
            // One created exactly when INV-1 was created was not entered after it.
            expect(gapOf(credit('2026-09-30 10:00:00.000000'))).to.deep.equal([['INV-2', 'unexplained']]);
            expect(logic.detectUnexplainedStatementGaps({ statements: [first, second], lines: [], writeoffs: credit('2026-09-30 10:00:00') })).to.have.length(1);
            // A microsecond later it was, and so is one created exactly when INV-2 was.
            expect(gapOf(credit('2026-09-30 10:00:00.000001'))).to.deep.equal([['INV-2', 'folded']]);
            expect(gapOf(credit('2026-10-31 10:00:00.000000'))).to.deep.equal([['INV-2', 'folded']]);
         });

         it('titles a frozen-vs-stamped drift as such, not as charges vs saved lines', () => {
            // Before the boundary: $100 charged, $100 stamped, $80 frozen. Only the stamped lines drifted from the issue.
            const drifted = current({ invoice_number: 'INV-1', total_charges: 100, stamped_lines_total: 100, frozen_lines_total: 80, after_activation: false });
            const [issue] = logic.detectUnexplainedStatementGaps({ statements: [drifted], lines: [billed(1, 100)] });
            expect(issue.title).to.equal('INV-1: its stamped lines differ from what was issued by $20.00');
            expect(issue.title).to.not.include('charges and saved lines');
            expect(issue.explanation).to.equal('When it was issued it froze $80.00 of lines, but the lines stamped on it now total $100.00, so lines were added, changed or removed after issue. ' +
               'Charges of $100.00 match the stamped lines. It was issued before the integrity check was switched on, so it needs a person to look at it.');
            // A charges failure is titled by the charges and what they were compared with.
            const [charges] = logic.detectUnexplainedStatementGaps({ statements: [current({ invoice_number: 'INV-1', total_charges: 142.75, after_activation: false })], lines: [billed(1, 100)] });
            expect(charges.title).to.equal('INV-1: charges and lines differ by $42.75');
         });

         it('says when the stamped lines reconcile to the charges through a folded write-off: $70 charges = $100 stamped − $30 folded credit', () => {
            // $70 charged, $100 stamped, a $30 job credit folded in, but the issue froze $80 of lines.
            const folded = current({ invoice_number: 'INV-1', total_charges: 70, stamped_lines_total: 100, frozen_lines_total: 80, folded_writeoffs: -30 });
            const [gap] = logic.statementGaps({ statements: [folded], lines: [billed(1, 100)] });
            expect(gap.failed).to.deep.equal(['frozen']);
            const [issue] = logic.detectStatementLinesMismatch({ statements: [folded], lines: [billed(1, 100)] });
            expect(issue.title).to.equal('INV-1: its lines no longer match what was issued');
            expect(issue.explanation).to.equal('When it was issued it froze $80.00 of lines, but the lines stamped on it now total $100.00, so lines were added, changed or removed after issue. ' +
               'The charges reconcile to the stamped lines through the folded write-off: $70.00 charges = $100.00 stamped − $30.00 folded credit. ' +
               'A statement issued by the current billing code must balance exactly.');
            expect(issue.explanation).to.not.include('match the stamped lines');
         });

         it('with an open flag on the same statement, the blocking card names the same failed comparison as the statement card', () => {
            const folded = current({ invoice_number: 'INV-1', total_charges: 70, stamped_lines_total: 100, frozen_lines_total: 80, folded_writeoffs: -30 });
            const opened = { flag_id: 5, account_id: 9001, billing_entity_id: 1, customer_id: 7, code: 'statement_lines_mismatch', resolved_at: null,
               detail: { statements: [{ invoiceId: 1, number: 'INV-1', gap: 20 }], count: 1 } };
            const { issues } = explainOne([billed(1, 100)], { statements: [folded], openFlags: [opened] });
            const card = issues.find(i => i.code === 'statement_lines_mismatch'), blocking = issues.find(i => i.code === 'integrity_flag');
            const comparison = 'When it was issued it froze $80.00 of lines, but the lines stamped on it now total $100.00, so lines were added, changed or removed after issue. ' +
               'The charges reconcile to the stamped lines through the folded write-off: $70.00 charges = $100.00 stamped − $30.00 folded credit.';
            expect(card.explanation).to.equal(`${comparison} A statement issued by the current billing code must balance exactly.`);
            expect(blocking.title).to.equal('Billing is blocked: a statement issued after the check was switched on failed the statement check');
            expect(blocking.explanation).to.equal(`INV-1: ${comparison} Finalize, CSV and sending a draft are refused until this is fixed (the check clears itself on the next run) or an admin acknowledges it with a reason.`);
            expect(blocking.explanation).to.not.include('do not explain').and.to.not.include('no record of what was billed');
         });

         it('after the statement is repaired but before the flag clears, the blocking card recalls the comparison that failed, not a missing record', () => {
            // Opened when $70 charges reconciled to $100 stamped − $30 folded credit, but the issue had frozen $80 of lines.
            const original = current({ invoice_number: 'INV-1', total_charges: 70, stamped_lines_total: 100, frozen_lines_total: 80, folded_writeoffs: -30 });
            const detail = checks.statementLinesFailure([original], [billed(1, 100)]);
            expect(detail).to.deep.equal({ statements: [{ invoiceId: 1, number: 'INV-1', gap: 20, failed: ['frozen'] }], count: 1 });
            // Since then it was re-issued: the frozen lines match the stamped ones and nothing fails.
            const repaired = current({ invoice_number: 'INV-1', total_charges: 70, stamped_lines_total: 100, frozen_lines_total: 100, folded_writeoffs: -30 });
            const cardFor = saved => explainOne([billed(1, 100)], { statements: [repaired], openFlags: [{ flag_id: 5, account_id: 9001, billing_entity_id: 1, customer_id: 7,
               code: 'statement_lines_mismatch', resolved_at: null, detail: JSON.stringify(saved) }] }).issues.find(i => i.code === 'integrity_flag');
            const blocked = 'Those rows no longer fail the check. Finalize, CSV and sending a draft are refused until this is fixed (the check clears itself on the next run) or an admin acknowledges it with a reason.';
            const card = cardFor(detail);
            expect(card.suggestedFix.action).to.equal('await_integrity_check');
            expect(card.explanation).to.equal(`When this flag was opened: INV-1: Its stamped lines differed from the lines frozen when it was issued. ${blocked}`);
            expect(card.explanation).to.not.include('do not explain').and.to.not.include('no record').and.to.not.include('charges differed');
            // A flag saved before the comparison was recorded is described neutrally.
            const older = cardFor({ statements: [{ invoiceId: 1, number: 'INV-1', gap: 20 }], count: 1 });
            expect(older.explanation).to.equal(`When this flag was opened: INV-1: It failed the statement check (which comparison failed was not recorded). ${blocked}`);
         });
      });
   });

   describe('existing audit discrepancy kinds in plain English', () => {
      const kinds = ['duplicate_same_day_parent_invoices', 'stale_rolled_forward_balance', 'writeoff_on_paid_invoice', 'invoice_remaining_drift',
         'stale_parent_remaining', 'paid_flag_mismatch_open', 'paid_flag_mismatch_closed', 'writeoff_exceeds_invoice', 'unlinked_payments',
         'unbilled_pre_bill_transactions'];
      it('maps every kind to a title, explanation and suggested fix with a severity', () => {
         const issues = logic.mapAuditDiscrepancies(kinds.map(kind => ({ kind, severity: 'low', detail: `detail for ${kind}`, diff_amount: -12.5 })), { customerId: 7, entityId: 1 });
         expect(issues.map(i => i.code)).to.deep.equal(kinds);
         for (const issue of issues) {
            expect(['money', 'record', 'info']).to.include(issue.severity);
            expect(issue.title).to.be.a('string').and.not.equal(issue.code.replace(/_/g, ' '));
            expect(issue.explanation).to.be.a('string').and.not.equal('');
            expect(issue.suggestedFix).to.have.all.keys('action', 'label', 'route');
            expect(issue.amount).to.equal(12.5);
         }
      });
      it('reports the money for kinds that only list ledger rows: unlinked payments and stale unbilled work', () => {
         const rows = {
            payments: [{ payment_id: 1, payment_amount: -120.5 }, { payment_id: 2, payment_amount: -30 }, { payment_id: 3, payment_amount: -999 }],
            transactions: [{ transaction_id: 11, total_transaction: 80 }, { transaction_id: 12, total_transaction: '45.25' }, { transaction_id: 13, total_transaction: 500 }]
         };
         const [pay, stale, plain] = logic.mapAuditDiscrepancies([
            { kind: 'unlinked_payments', detail: 'd', payment_ids: [1, 2] },
            { kind: 'unbilled_pre_bill_transactions', detail: 'd', transaction_ids: [11, 12] },
            { kind: 'invoice_remaining_drift', detail: 'd', diff_amount: -12.5 }
         ], { customerId: 7, entityId: 1 }, rows);
         expect(pay.amount).to.equal(150.5);      // only the listed payments, as a positive amount at risk
         expect(stale.amount).to.equal(125.25);   // only the listed lines
         expect(plain.amount).to.equal(12.5);     // a kind that carries diff_amount keeps using it
         // Without the rows there is nothing to sum: the card says 0 rather than inventing a figure.
         expect(logic.mapAuditDiscrepancies([{ kind: 'unlinked_payments', detail: 'd', payment_ids: [1] }], { customerId: 7, entityId: 1 })[0].amount).to.equal(0);
      });
      it('keeps the audit\'s own grading: an info drift (fully covered by write-off credit) is not a money issue; a partly covered one shows the uncovered amount', () => {
         const [covered, partly, large] = logic.mapAuditDiscrepancies([
            { kind: 'invoice_remaining_drift', severity: 'info', detail: 'd', diff_amount: 300, absorbed_by_writeoff_credit: 300, uncovered_amount: 0 },
            { kind: 'invoice_remaining_drift', severity: 'medium', detail: 'd', diff_amount: 300, absorbed_by_writeoff_credit: 120, uncovered_amount: 180 },
            { kind: 'invoice_remaining_drift', severity: 'high', detail: 'd', diff_amount: -900 }
         ], { customerId: 7, entityId: 1 });
         expect(covered).to.include({ severity: 'info', amount: 300 });
         expect(partly).to.include({ severity: 'money', amount: 180 });
         expect(large).to.include({ severity: 'money', amount: 900 });
      });
      it('a balance mismatch on an older, rolled-forward statement is history (record); on the newest statement it is money', () => {
         const invoices = [
            { customer_invoice_id: 10, parent_invoice_id: null, invoice_date: '2026-09-30' },
            { customer_invoice_id: 11, parent_invoice_id: 10, invoice_date: '2026-09-30' }, // a child snapshot, not a statement
            { customer_invoice_id: 20, parent_invoice_id: null, invoice_date: '2026-10-31' }
         ];
         expect(logic.newestStatementIds(invoices)).to.deep.equal([20]);
         const [older, newest] = logic.mapAuditDiscrepancies([
            { kind: 'invoice_remaining_drift', severity: 'high', detail: 'd', diff_amount: 900, parent_invoice_id: 10 },
            { kind: 'invoice_remaining_drift', severity: 'high', detail: 'd', diff_amount: 900, parent_invoice_id: 20 }
         ], { customerId: 7, entityId: 1 }, { newestStatementIds: logic.newestStatementIds(invoices) });
         expect(older.severity).to.equal('record');
         expect(older.explanation).to.include('a newer statement already carries the client');
         expect(newest.severity).to.equal('money');
         expect(newest.explanation).to.not.include('older statement');
      });
      it('carries refs and degrades gracefully for an unknown kind', () => {
         const [pay, unknown] = logic.mapAuditDiscrepancies([{ kind: 'unlinked_payments', detail: 'd', payment_ids: [1, 2] }, { kind: 'mystery_kind', detail: 'x' }], { customerId: 7, entityId: null });
         expect(pay.refs).to.deep.equal([{ kind: 'payment', id: 1 }, { kind: 'payment', id: 2 }]);
         expect(unknown).to.include({ code: 'mystery_kind', severity: 'info', explanation: 'x' });
      });
   });
});

describe('explainer timeline', () => {
   const entity = { billing_entity_id: 1, name: 'Main business' };
   const inv = o => ({ customer_invoice_id: 1, parent_invoice_id: null, customer_id: 7, billing_entity_id: 1, invoice_number: 'INV-1',
      invoice_date: '2026-05-07', end_date: '2026-04-30', due_date: '2026-06-07', beginning_balance: 400, total_charges: 442.75, total_write_offs: 0,
      total_amount_due: 842.75, remaining_balance_on_invoice: 842.75, is_invoice_paid_in_full: false, sent_locked: false, notes: '',
      created_at: new Date('2026-05-07T10:00:00Z'), created_at_exact: '2026-05-07 10:00:00.000000', ...o });
   const parents = [inv(), inv({ customer_invoice_id: 2, invoice_number: 'INV-2', invoice_date: '2026-06-07', end_date: '2026-05-31', beginning_balance: 542.75,
      total_amount_due: 600, remaining_balance_on_invoice: 600, created_at: new Date('2026-06-07T10:00:00Z'), created_at_exact: '2026-06-07 10:00:00.000000' })];
   const payments = [{ payment_id: 5, customer_id: 7, billing_entity_id: 1, customer_invoice_id: 1, payment_date: '2026-05-20', payment_amount: -300,
      created_at: new Date('2026-05-20T10:00:00Z'), created_at_exact: '2026-05-20 10:00:00.000000' }];
   const lines = [
      line({ transaction_id: 1, customer_invoice_id: 1, quantity: 2, total_transaction: 200, transaction_date: '2026-04-20' }),
      line({ transaction_id: 2, customer_invoice_id: 1, quantity: 1.5, total_transaction: 242.75, transaction_date: '2026-04-25' }),
      line({ transaction_id: 3, customer_invoice_id: 2, quantity: 1, total_transaction: 60, transaction_date: '2026-04-28' }),
      line({ transaction_id: 4, customer_invoice_id: 2, quantity: 2, total_transaction: 140, transaction_date: '2026-05-15' }),
      line({ transaction_id: 5, quantity: 3, total_transaction: 150, transaction_date: '2026-06-02' })
   ];

   it('lists issued statements oldest first with carried-in, new charges, payments and the balance after', () => {
      const audit = auditCustomerLedger({ customer: { customer_id: 7, display_name: 'Test Client' }, invoices: parents, payments, writeoffs: [],
         transactions: lines.map(l => ({ ...l, billing_entity_id: 1 })) });
      const { entries, unbilled } = logic.buildTimeline({ audit, invoices: parents, payments, writeoffs: [], lines, entity });
      expect(entries.map(e => e.number)).to.deep.equal(['INV-1', 'INV-2']);
      expect(entries[0]).to.include({ invoiceId: 1, date: '2026-05-07', workThrough: '2026-04-30', carriedIn: 400, balanceAfter: 542.75 });
      expect(entries[0].newCharges).to.deep.equal({ lines: 2, hours: 3.5, amount: 442.75, late: { lines: 0, amount: 0 } });
      expect(entries[0].payments).to.deep.equal([{ paymentId: 5, date: '2026-05-20', amount: 300 }]);
      expect(entries[0].writeOffs).to.deep.equal([]);
      expect(entries[0].credits).to.deep.equal([]);
      // Two of the second statement's lines are dated on or before the first one's work-through date.
      expect(entries[1].newCharges).to.deep.equal({ lines: 2, hours: 3, amount: 200, late: { lines: 1, amount: 60 } });
      expect(unbilled).to.deep.equal({ lines: 1, hours: 3, amount: 150 });
   });

   describe('statements issued by the current code are built from their frozen issue, so adjustments are not lost', () => {
      const frozen = o => ({ customer_invoice_id: 1, customer_id: 7, entity_id: 1, has_issue: true, is_replacement: false, frozen_lines_total: 100, frozen_line_count: 1,
         frozen_hours: 1, frozen_credit_applied: 0, folded_writeoffs: 0, ...o });
      const breakdown = (id, remaining) => ({ invoice_breakdown: [{ root_id: id, expected_remaining: remaining }] });
      const owed = (e, extra = 0) => Math.round((e.carriedIn + e.newCharges.amount - e.payments.reduce((n, p) => n + p.amount, 0) -
         e.writeOffs.reduce((n, w) => n + w.amount, 0) - e.credits.reduce((n, c) => n + c.amount, 0) + extra) * 100) / 100;

      it('shows a job write-off folded into the charges as a write-off: $100 of work less $30 folded is $70', () => {
         const folded = inv({ customer_invoice_id: 1, beginning_balance: 0, total_charges: 70, total_amount_due: 70, remaining_balance_on_invoice: 70 });
         const work = [line({ transaction_id: 1, customer_invoice_id: 1, quantity: 1, total_transaction: 100, transaction_date: '2026-04-20' })];
         const { entries } = logic.buildTimeline({ audit: breakdown(1, 70), invoices: [folded], payments: [], writeoffs: [], lines: work, entity,
            statements: [frozen({ folded_writeoffs: -30 })] });
         expect(entries[0].newCharges).to.deep.equal({ lines: 1, hours: 1, amount: 100, late: { lines: 0, amount: 0 } });
         expect(entries[0].writeOffs).to.deep.equal([{ id: null, kind: 'folded_into_charges', date: '2026-05-07', amount: 30 }]);
         expect(entries[0]).to.include({ carriedIn: 0, balanceAfter: 70, reconciles: true, source: 'issue' });
         expect(owed(entries[0])).to.equal(entries[0].balanceAfter);
      });

      it('shows a void-and-rebill replacement\'s correction lines as its lines, though none is stamped on a transaction', () => {
         const replacement = inv({ customer_invoice_id: 2, invoice_number: 'INV-1R', invoice_date: '2026-06-01', end_date: '2026-05-31', beginning_balance: 40,
            total_charges: 150, total_amount_due: 190, remaining_balance_on_invoice: 140 });
         const paid = [{ payment_id: 5, customer_id: 7, billing_entity_id: 1, customer_invoice_id: 2, payment_date: '2026-06-10', payment_amount: -50 }];
         const { entries } = logic.buildTimeline({ audit: breakdown(2, 140), invoices: [replacement], payments: paid, writeoffs: [], lines: [], entity,
            statements: [frozen({ customer_invoice_id: 2, is_replacement: true, frozen_lines_total: 150, frozen_line_count: 2, frozen_hours: 0 })] });
         expect(entries[0].newCharges).to.deep.equal({ lines: 2, hours: 0, amount: 150, late: { lines: 0, amount: 0 } });
         expect(entries[0]).to.include({ carriedIn: 40, balanceAfter: 140, reconciles: true, source: 'replacement' });
         expect(owed(entries[0])).to.equal(140);
         // Without the frozen issue the same statement would have shown no lines at all and failed to reconcile.
         const legacy = logic.buildTimeline({ audit: breakdown(2, 140), invoices: [replacement], payments: paid, writeoffs: [], lines: [], entity }).entries[0];
         expect(legacy.newCharges.lines).to.equal(0);
         expect(legacy.reconciles).to.equal(false);
      });

      it('shows held credit applied at issue as a credit', () => {
         const withCredit = inv({ customer_invoice_id: 1, beginning_balance: 0, total_charges: 100, total_amount_due: 70, remaining_balance_on_invoice: 70 });
         const work = [line({ transaction_id: 1, customer_invoice_id: 1, quantity: 1, total_transaction: 100, transaction_date: '2026-04-20' })];
         const { entries } = logic.buildTimeline({ audit: breakdown(1, 70), invoices: [withCredit], payments: [], writeoffs: [], lines: work, entity,
            statements: [frozen({ frozen_credit_applied: 30 })] });
         expect(entries[0].credits).to.deep.equal([{ id: null, kind: 'held_credit_applied', amount: 30 }]);
         expect(entries[0].reconciles).to.equal(true);
      });

      it('lists held credit once when finalize also posted its linked compatibility payment: $100 statement, $30 credit -> one $30 credit, $70', () => {
         const withCredit = inv({ customer_invoice_id: 1, beginning_balance: 0, total_charges: 100, total_amount_due: 70, remaining_balance_on_invoice: 70 });
         const work = [line({ transaction_id: 1, customer_invoice_id: 1, quantity: 1, total_transaction: 100, transaction_date: '2026-04-20' })];
         // The row receipt-ledger.consumeCredit writes at finalize, on the issued statement itself, and its application.
         const receiptCredit = { payment_id: 11, customer_id: 7, billing_entity_id: 1, customer_invoice_id: 1, payment_date: '2026-05-07', payment_amount: -30,
            form_of_payment: 'Receipt credit', note: 'Credit #4 from receipt #2; Finalize', created_at_exact: '2026-05-07 10:00:00.000000' };
         const application = { application_id: 21, customer_id: 7, entity_id: 1, credit_id: 4, compatibility_payment_id: 11, carrying_invoice_id: 1, amount: '30.00', direction: 1, source_kind: 'held_receipt' };
         const { entries } = logic.buildTimeline({ audit: breakdown(1, 70), invoices: [withCredit], payments: [receiptCredit], writeoffs: [], lines: work, entity,
            statements: [frozen({ frozen_credit_applied: 30 })], creditApplications: [application] });
         expect(entries[0].credits).to.deep.equal([{ id: 21, kind: 'held_credit_applied', paymentId: 11, amount: 30 }]);
         expect(entries[0].payments).to.deep.equal([]);
         expect(entries[0]).to.include({ carriedIn: 0, balanceAfter: 70, reconciles: true });
         expect(owed(entries[0])).to.equal(70);
         // A real payment on the same statement still shows as a payment.
         const cash = { payment_id: 12, customer_id: 7, billing_entity_id: 1, customer_invoice_id: 1, payment_date: '2026-05-20', payment_amount: -20 };
         const paidToo = logic.buildTimeline({ audit: breakdown(1, 50), invoices: [withCredit], payments: [receiptCredit, cash], writeoffs: [], lines: work, entity,
            statements: [frozen({ frozen_credit_applied: 30 })], creditApplications: [application] }).entries[0];
         expect(paidToo.payments).to.deep.equal([{ paymentId: 12, date: '2026-05-20', amount: 20 }]);
         expect(paidToo.credits.map(c => c.amount)).to.deep.equal([30]);
         expect(paidToo.reconciles).to.equal(true);
      });

      it('shows a job write-off listed separately on the statement (no customer_invoice_id): $100 less a $30 shown write-off is $70', () => {
         const shown = inv({ customer_invoice_id: 1, beginning_balance: 0, total_charges: 100, total_write_offs: -30, total_amount_due: 70, remaining_balance_on_invoice: 70 });
         const work = [line({ transaction_id: 1, customer_invoice_id: 1, quantity: 1, total_transaction: 100, transaction_date: '2026-04-20' })];
         const jobWriteOff = { writeoff_id: 9, customer_id: 7, billing_entity_id: 1, customer_invoice_id: null, customer_job_id: 50, writeoff_date: '2026-05-01', writeoff_amount: -30 };
         const { entries } = logic.buildTimeline({ audit: breakdown(1, 70), invoices: [shown], payments: [], writeoffs: [jobWriteOff], lines: work, entity,
            statements: [frozen({ frozen_writeoff_total: -30, frozen_job_writeoffs: [{ writeoff_id: 9, writeoff_date: '2026-05-01T07:00:00.000Z', writeoff_amount: '-30.00' }] })] });
         expect(entries[0].writeOffs).to.deep.equal([{ id: 9, date: '2026-05-01', amount: 30 }]);
         expect(entries[0].newCharges.amount).to.equal(100);
         expect(entries[0]).to.include({ balanceAfter: 70, reconciles: true });
         expect(owed(entries[0])).to.equal(70);
         // Write-offs the issue counted from older, absorbed chains (no job row to name) are one remaining line.
         const absorbed = logic.buildTimeline({ audit: breakdown(1, 60), invoices: [inv({ customer_invoice_id: 1, beginning_balance: 0, total_charges: 100, total_write_offs: -40,
            total_amount_due: 60, remaining_balance_on_invoice: 60 })], payments: [], writeoffs: [jobWriteOff], lines: work, entity,
            statements: [frozen({ frozen_writeoff_total: -40, frozen_job_writeoffs: [{ writeoff_id: 9, writeoff_date: '2026-05-01', writeoff_amount: -30 }] })] }).entries[0];
         expect(absorbed.writeOffs).to.deep.equal([{ id: 9, date: '2026-05-01', amount: 30 }, { id: null, kind: 'counted_at_issue', date: '2026-05-07', amount: 10 }]);
         expect(absorbed.reconciles).to.equal(true);
      });

      it('explains a credit memo followed by its reversal: both correction postings are listed and the statement reconciles', () => {
         const parent = inv({ customer_invoice_id: 1, beginning_balance: 0, total_charges: 100, total_amount_due: 100, remaining_balance_on_invoice: 100 });
         const work = [line({ transaction_id: 1, customer_invoice_id: 1, quantity: 1, total_transaction: 100, transaction_date: '2026-04-20' })];
         const corrections = [
            { posting_id: 31, customer_id: 7, billing_entity_id: 1, invoice_id: 1, snapshot_id: 2, kind: 'credit_memo', source_id: 5, amount: '-40.00' },
            { posting_id: 32, customer_id: 7, billing_entity_id: 1, invoice_id: 1, snapshot_id: 3, kind: 'credit_memo_reversal', source_id: 6, amount: '40.00' }];
         const { entries } = logic.buildTimeline({ audit: breakdown(1, 100), invoices: [parent], payments: [], writeoffs: [], lines: work, entity, corrections,
            statements: [frozen()] });
         expect(entries[0].credits).to.deep.equal([{ id: 31, kind: 'credit_memo', amount: 40 }, { id: 32, kind: 'credit_memo_reversal', amount: -40 }]);
         expect(entries[0]).to.include({ balanceAfter: 100, reconciles: true });
         // With only the memo still standing, the statement owes $60.
         const memoOnly = logic.buildTimeline({ audit: breakdown(1, 60), invoices: [parent], payments: [], writeoffs: [], lines: work, entity, corrections: [corrections[0]],
            statements: [frozen()] }).entries[0];
         expect(memoOnly).to.include({ balanceAfter: 60, reconciles: true });
      });

      it('a historical statement (no frozen issue) keeps its stamped lines', () => {
         const parent = inv({ customer_invoice_id: 1, beginning_balance: 0, total_charges: 100, total_amount_due: 100, remaining_balance_on_invoice: 100 });
         const work = [line({ transaction_id: 1, customer_invoice_id: 1, quantity: 1, total_transaction: 100, transaction_date: '2026-04-20' })];
         const { entries } = logic.buildTimeline({ audit: breakdown(1, 100), invoices: [parent], payments: [], writeoffs: [], lines: work, entity,
            statements: [{ customer_invoice_id: 1, has_issue: false }] });
         expect(entries[0]).to.include({ source: 'stamped_lines', reconciles: true });
         expect(entries[0].newCharges).to.deep.include({ lines: 1, amount: 100 });
      });
   });

   it('prices only the unbilled work today\'s statement would include; the rest stays out of the balance', () => {
      const audit = { invoice_breakdown: [] };
      const { unbilled } = logic.buildTimeline({ audit, invoices: [], payments: [], writeoffs: [], entity, lines: [
         line({ transaction_id: 1, total_transaction: 40, in_period: true }), line({ transaction_id: 2, total_transaction: 25, in_period: false }),
         line({ transaction_id: 3, total_transaction: 10 })] });
      expect(unbilled).to.deep.equal({ lines: 2, hours: 2, amount: 50 });
   });

   it('closes with a now entry: the displayed balance is the engine\'s, with the audit and AR comparisons in their own fields', () => {
      const now = logic.buildNowEntry({ unbilled: { lines: 1, hours: 3, amount: 150 }, heldCredit: 30, balance: 70, preCreditBalance: 100, auditBalance: 100,
         billedAr: 0, engineOutstanding: 0, auditOutstanding: 0 });
      expect(now).to.deep.equal({ kind: 'now', unbilled: { lines: 1, hours: 3, amount: 150 }, heldCredit: 30, balance: 70, balanceSource: 'engine',
         preCreditBalance: 100, auditBalance: 100, billedAr: 0, agrees: true, arAgrees: true, outstandingAgrees: true });
      const drift = logic.buildNowEntry({ unbilled: {}, balance: 750, preCreditBalance: 750, auditBalance: 700, billedAr: 10, engineOutstanding: 0 });
      expect(drift).to.include({ agrees: false, arAgrees: false });
   });

   it('a one-cent difference is a difference, in both directions: the now entry does not agree and a statement does not reconcile', () => {
      for (const [a, b] of [[100.01, 100.02], [100.02, 100.01]]) {
         const now = logic.buildNowEntry({ unbilled: {}, balance: a, preCreditBalance: a, auditBalance: b, billedAr: a, engineOutstanding: b, auditOutstanding: a });
         expect(now, `${a} vs ${b}`).to.include({ agrees: false, arAgrees: false, outstandingAgrees: false });
         expect(logic.buildNowEntry({ unbilled: {}, balance: a, preCreditBalance: a, auditBalance: a }).agrees).to.equal(true);
         // $a of explained charges against a balance of $b.
         const parent = { customer_invoice_id: 1, parent_invoice_id: null, customer_id: 7, billing_entity_id: 1, invoice_number: 'INV-1', invoice_date: '2026-05-07',
            end_date: '2026-04-30', beginning_balance: 0, total_charges: a, remaining_balance_on_invoice: b };
         const work = [line({ transaction_id: 1, customer_invoice_id: 1, total_transaction: a, transaction_date: '2026-04-20' })];
         const [entry] = logic.buildTimeline({ audit: { invoice_breakdown: [{ root_id: 1, expected_remaining: b }] }, invoices: [parent], payments: [], writeoffs: [], lines: work }).entries;
         expect(entry, `${a} vs ${b}`).to.include({ balanceAfter: b, reconciles: false });
         expect(logic.buildTimeline({ audit: { invoice_breakdown: [{ root_id: 1, expected_remaining: a }] }, invoices: [parent], payments: [], writeoffs: [], lines: work })
            .entries[0].reconciles).to.equal(true);
      }
   });

   describe('the whole answer (assemble)', () => {
      const part = (entityId, extra) => ({ entity: { billing_entity_id: entityId, name: `Business ${entityId}` }, entries: [], unbilled: { lines: 0, hours: 0, amount: 0 }, issues: [],
         auditBalance: 0, audit: { totals: { outstanding_invoices: 0 } }, engine: null, ar: null, ...extra });
      const engine = (invoiceTotal, preCreditTotal, heldCreditAvailable = 0) => ({ invoiceTotal, preCreditTotal, outstanding: 0, heldCreditAvailable, heldCreditApplied: preCreditTotal - invoiceTotal });
      const now = body => body.timeline[body.timeline.length - 1];

      it('shows the post-credit figure Create invoices shows: $100 due with $30 held credit is $70', () => {
         const body = explainService.assemble({ customer: { customer_id: 7, display_name: 'Dummy Client' }, customerId: 7,
            parts: [part(1, { auditBalance: 100, engine: engine(70, 100, 30), ar: 0 })] });
         expect(now(body)).to.include({ kind: 'now', balance: 70, preCreditBalance: 100, auditBalance: 100, heldCredit: 30, balanceSource: 'engine' });
         expect(body.timeline).to.have.length(1);
      });
      it('keeps a business whose only activity is held credit', () => {
         const body = explainService.assemble({ customer: { customer_id: 7, display_name: 'Dummy Client' }, customerId: 7,
            parts: [part(1, { auditBalance: 0, engine: engine(0, 0, 0), ar: 0 }), part(2, { auditBalance: 0, engine: engine(0, 0, 45), ar: 0 })] });
         expect(now(body).byEntity.map(e => e.entityId)).to.deep.equal([2]);
         expect(now(body).heldCredit).to.equal(45);
      });
      it('falls back to the audit figure only when the engine could not be read', () => {
         const body = explainService.assemble({ customer: { customer_id: 7 }, customerId: 7, parts: [part(1, { auditBalance: 123.45 })] });
         expect(now(body)).to.include({ balance: 123.45, balanceSource: 'audit' });
         expect(now(body)).to.not.have.property('preCreditBalance');
      });
      it('sorts money issues first', () => {
         const issue = (code, severity, amount) => ({ code, severity, amount });
         const body = explainService.assemble({ customer: { customer_id: 7 }, customerId: 7,
            parts: [part(1, { auditBalance: 1, issues: [issue('a', 'info', 9), issue('b', 'money', 1), issue('c', 'money', 5)] })] });
         expect(body.issues.map(i => i.code)).to.deep.equal(['c', 'b', 'a']);
         expect(body.summary).to.deep.equal({ issues: 3, money: 2 });
      });
   });
});

describe('pre-bill checks', () => {
   const rows = [
      { customer_id: 7, billing_entity_id: 1, lastWorkThrough: '2026-10-31', openDraftId: null },
      { customer_id: 8, billing_entity_id: 1, lastWorkThrough: '2026-10-31', openDraftId: 12 },
      { customer_id: 9, billing_entity_id: 1, lastWorkThrough: '2026-10-31', openDraftId: null }
   ];
   const lines = [
      line({ transaction_id: 1, rule_reasons: ['Unlisted work'] }),
      line({ transaction_id: 2, job_entity_id: 2 }),
      line({ transaction_id: 3, transaction_date: '2026-10-15' }),
      line({ transaction_id: 4, customer_id: 9, customer_invoice_id: 3, rule_reasons: ['x'], job_entity_id: 2 })
   ];

   it('gives every row { count, codes } holding only codes that change the next statement', () => {
      const checks = logic.preBillChecks({ rows, lines });
      expect(checks.get('7:1')).to.deep.equal({ count: 3, codes: ['unbilled_not_billable_type', 'wrong_business_job', 'late_work'] });
      expect(checks.get('8:1')).to.deep.equal({ count: 1, codes: ['open_draft'] });
      expect(checks.get('9:1')).to.deep.equal({ count: 0, codes: [] });
      for (const value of checks.values()) expect(value).to.have.all.keys('count', 'codes');
   });

   it('counts a pending bill-day write-off only for a legacy gate', () => {
      const statements = [statement({ customer_id: 9, total_write_offs: 50 })];
      const writeoffs = [{ writeoff_id: 9, customer_id: 9, entity_id: 1, writeoff_date: '2026-09-30', writeoff_amount: -50, created_at_exact: '2026-09-30 09:00:00.000000' }];
      expect(logic.preBillChecks({ rows, lines: [], statements, writeoffs }).get('9:1').codes).to.deep.equal([]);
      expect(logic.preBillChecks({ rows, lines: [], statements, writeoffs, legacyGate: true }).get('9:1').codes).to.deep.equal(['billday_writeoff_double_credit']);
   });

   it('loads the whole grid with two queries, however many clients are listed, across every business', async () => {
      const calls = [];
      const db = { raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } };
      const many = Array.from({ length: 60 }, (_, i) => ({ customer_id: i + 1, billing_entity_id: 1 + (i % 2) }));
      const loaded = await queries.loadPreBillRows(db, 9001, many, { period: { billingDate: '2026-11-28', workThroughDate: '2026-11-28' } });
      expect(calls).to.have.length(2);
      // Lines query bindings: [account, client ids, period...] (no tracker activation: the grid reads no audit event);
      // the account and the client list are separate.
      expect(calls[0].bindings[0]).to.equal(9001);
      expect(calls[0].bindings[1]).to.be.an('array').with.length(60);
      expect(calls[0].bindings[1]).to.deep.equal(many.map(r => r.customer_id));
      expect(calls[0].bindings).to.have.length(3);
      expect(calls[0].sql).to.not.include('audit_events');
      expect(JSON.parse(calls[1].bindings[1])).to.have.length(60);
      expect(loaded).to.deep.equal({ lines: [], statements: [], writeoffs: [] });
      // The newest-statement and write-off query reads the billing-scoped projection, not public.* with a stored-id filter.
      expect(calls[1].sql).to.match(/FROM customer_invoices i/).and.to.match(/FROM customer_writeoffs w/);
      expect(calls[1].sql).to.not.match(/public\.customer_(invoices|writeoffs)/);
      expect(calls[1].sql).to.include('w.created_at >= s.invoice_date::timestamp AND w.created_at < s.created_at');
   });

   it('takes the same newest statement as Explain when a same-day statement has no creation time (NULLS LAST)', async () => {
      // INV-1 netted a $50 write-off entered on its bill day before it was created; INV-2, issued the same day, has no created_at.
      const dated = statement({ customer_invoice_id: 1, invoice_number: 'INV-1', total_write_offs: 50 });
      const undated = statement({ customer_invoice_id: 2, invoice_number: 'INV-2', created_at_exact: null });
      const w = { writeoff_id: 9, customer_id: 7, entity_id: 1, writeoff_date: '2026-09-30', writeoff_amount: -50, created_at_exact: '2026-09-30 09:00:00.000000' };
      // Explain orders the dated statement last (newest) and, with the legacy gate on, counts the write-off for the next statement.
      const explained = logic.detectBilldayWriteoffDoubleCredit({ statements: [undated, dated], writeoffs: [w], legacyGate: true });
      expect(explained.map(i => [i.stage, i.affectsNextStatement])).to.deep.equal([['pending', true]]);
      // The grid's newest-statement query, ordered as PostgreSQL does: DESC puts NULL first unless the SQL says NULLS LAST.
      const db = { raw: async sql => {
         if (!sql.includes('jsonb_to_recordset')) return { rows: [] };
         const nullsLast = /i\.created_at DESC NULLS LAST/.test(sql);
         const at = s => s.created_at_exact;
         const [s] = [dated, undated].sort((a, b) => b.invoice_date.localeCompare(a.invoice_date) ||
            (at(a) === at(b) ? 0 : at(a) == null ? (nullsLast ? 1 : -1) : at(b) == null ? (nullsLast ? -1 : 1) : at(b).localeCompare(at(a))) ||
            b.customer_invoice_id - a.customer_invoice_id);
         const billday = at(s) == null ? [] : [w].filter(x => x.created_at_exact >= `${s.invoice_date} 00:00:00` && x.created_at_exact < at(s));
         return { rows: [{ customer_id: 7, entity_id: 1, customer_invoice_id: s.customer_invoice_id, invoice_number: s.invoice_number, invoice_date: s.invoice_date,
            end_date: s.end_date, created_at_exact: at(s), total_charges: s.total_charges, total_write_offs: s.total_write_offs, stamped_lines_total: 0,
            billday: billday.map(x => ({ writeoff_id: x.writeoff_id, writeoff_amount: x.writeoff_amount, writeoff_date: x.writeoff_date, created_at_exact: x.created_at_exact })) }] };
      } };
      const gridRows = [{ customer_id: 7, billing_entity_id: 1, lastWorkThrough: '2026-09-30', openDraftId: null }];
      const loaded = await queries.loadPreBillRows(db, 9001, gridRows, { period: { billingDate: '2026-11-28', workThroughDate: '2026-11-28' } });
      expect(loaded.statements.map(s => s.invoice_number)).to.deep.equal(['INV-1']);
      expect(logic.preBillChecks({ rows: gridRows, ...loaded, legacyGate: true }).get('7:1').codes).to.deep.equal(['billday_writeoff_double_credit']);
   });
});

describe('explainer loaders: what a statement for the period would include', () => {
   const period = { billingDate: '2026-11-28', workThroughDate: '2026-10-31' };

   it('applies the invoice pricing rule to unbilled lines: ordinary work stops at the cutoff, a recurring fee runs to the billing date', () => {
      const { test, sql, bindings } = queries.eligibility(period);
      const ordinary = (date, extra) => ({ transaction_date: date, priced_job: true, recurring: false, skipped: false, ...extra });
      expect(test(ordinary('2026-10-31'))).to.equal(true);
      expect(test(ordinary('2026-11-05'))).to.equal(false);              // after the cutoff: cannot be on this statement
      expect(test(ordinary('2026-12-05'))).to.equal(false);              // a future-dated line never is
      expect(test(ordinary('2026-11-05', { recurring: true }))).to.equal(true);   // recurring fee after the cutoff, on or before billing date
      expect(test(ordinary('2026-12-01', { recurring: true }))).to.equal(false);  // but not past the billing date
      expect(test(ordinary('2026-10-01', { skipped: true }))).to.equal(false);
      expect(test(ordinary('2026-10-01', { priced_job: false }))).to.equal(false); // the engine only prices lines with a job and job type
      expect(sql).to.include('x.transaction_date <= ? AND (x.transaction_date <= ? OR EXISTS');
      expect(bindings).to.deep.equal(['2026-11-28', '2026-10-31']);
      const same = queries.eligibility({ billingDate: '2026-11-28', workThroughDate: '2026-11-28' });
      expect(same.bindings).to.deep.equal(['2026-11-28']);
      expect(same.test(ordinary('2026-11-28'))).to.equal(true);
      expect(same.test(ordinary('2026-11-29'))).to.equal(false);
   });

   it('passes the period into the one lines query and limits only unbilled work to it', async () => {
      const calls = [];
      const db = { raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } };
      await queries.loadLines(db, 9001, [7, 8], { unbilledOnly: true, period });
      await queries.loadLines(db, 9001, [7], { entityId: 1, period });
      expect(calls).to.have.length(2);
      // The grid load (unbilled only) needs no tracker provenance or activation, so it has no audit read and no
      // activation timestamp binding: [account, clients, period...].
      expect(calls[0].bindings).to.deep.equal([9001, [7, 8], '2026-11-28', '2026-10-31']);
      expect(calls[0].sql).to.include('x.customer_invoice_id IS NULL AND x.is_transaction_billable AND (');
      expect(calls[0].sql).to.not.include('audit_events');
      expect(calls[0].sql).to.not.include('?::timestamp');
      expect(calls[0].sql).to.include('NULL::boolean AS after_branch');
      // Full explainer load: billed lines are always loaded, unbilled ones only when eligible.
      expect(calls[1].sql).to.include('AND (x.customer_invoice_id IS NOT NULL OR (');
      expect(calls[1].bindings).to.deep.equal([9001, [7], '2026-11-28', '2026-10-31', 1, [7], null]);
   });

   it('lets the domino guard load every unbilled line whatever its date ("any" period)', async () => {
      const calls = [];
      await queries.loadLines({ raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } }, 9001, [7], { period: 'any' });
      expect(calls[0].bindings).to.deep.equal([9001, [7], [7], null]);
      expect(calls[0].sql).to.not.include('in_period');
      expect(queries.eligibility('any').test({ transaction_date: '2099-01-01' })).to.equal(true);
   });

   it('loads every unbilled line for the explainer and marks the ones today\'s statement would price (in_period)', async () => {
      const calls = [];
      await queries.loadLines({ raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } }, 9001, [7],
         { period: 'any', pricePeriod: period, trackerSince: '2026-11-01 00:00:00' });
      expect(calls[0].sql).to.include('AS in_period').and.to.include('l.in_period');
      expect(calls[0].sql).to.include('OR true)'); // nothing is dropped from the diagnostic load
      expect(calls[0].bindings).to.deep.equal(['2026-11-28', '2026-10-31', 9001, [7], [7], '2026-11-01 00:00:00']);
   });

   it('keeps work created before the activation out of the tracker-source invariant, and reads tracker provenance from the audited insert image', async () => {
      const calls = [];
      await queries.loadLines({ raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } }, 9001, [7], { trackerSince: '2026-11-01 00:00:00' });
      const { sql, bindings } = calls[0];
      expect(sql).to.include('WHEN bs.since IS NULL THEN true WHEN l.created_at IS NOT NULL THEN l.created_at >= bs.since');
      expect(sql).to.include('CROSS JOIN (SELECT ?::timestamp AS since) bs');
      expect(sql).to.not.include('COALESCE(x.created_at >= ?::timestamp, true)'); // a NULL created_at is not "after the boundary"
      expect(sql).to.not.include('legacy_work_cost_estimates'); // migration 045 is not the boundary of this guard
      expect(bindings).to.include('2026-11-01 00:00:00');
      expect(sql).to.include("v.entity='customer_transactions' AND v.action='insert'");
      expect(sql).to.include("v.after_value->>'source_timesheet_entry_id' IS NOT NULL");
      expect(sql).to.include('UNION ALL SELECT transaction_id, entry_id FROM audited WHERE entry_id IS NOT NULL');
      expect(sql).to.include('GROUP BY e.transaction_id');
      expect(sql).to.include('LEFT JOIN links ON links.transaction_id=l.transaction_id');
      expect(sql).to.include('ELSE ins.occurred_at >= bs.since END');
   });

   it('keeps aliases unique in the outer work-line query with an active tracker boundary', async () => {
      let sql;
      await queries.loadLines({ raw: async text => { sql = text; return { rows: [] }; } }, 9001, [7],
         { period: 'any', entityId: 1, trackerEvidence: 'active', trackerSince: '2026-11-01 00:00:00' });
      // The preceding CTEs have their own alias scopes.
      const outer = sql.slice(sql.lastIndexOf('FROM resolved l'));
      const relations = /\b(?:FROM|JOIN)\s+([\w.]+|\(SELECT [^)]+\))(?:\s+(?:AS\s+)?(?!ON\b)(\w+))?/gi;
      const aliases = Array.from(outer.matchAll(relations), ([, table, alias]) => (alias || table).toLowerCase());
      expect(aliases).to.include.members(['b', 'bs']);
      expect(new Set(aliases).size).to.equal(aliases.length);
   });

   it('skips unused tracker provenance and bounds active evidence while keeping legacy lines of unknown age', async () => {
      const calls = [];
      const db = { raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } };
      const options = { period: 'any', entityId: 1, trackerSince: '2026-11-01', yearNotesOnly: true };
      await queries.loadLines(db, 9001, [7], { ...options, trackerEvidence: false });
      await queries.loadLines(db, 9001, [7], { ...options, trackerEvidence: 'active' });
      expect(calls[0].sql).not.to.include('audit_events');
      expect(calls[0].bindings).to.deep.equal([9001, [7], 1]);
      expect(calls[1].sql).to.include('WHERE created_at >= ?::timestamp OR created_at IS NULL');
      expect(calls[1].bindings).to.deep.equal([9001, [7], 1, options.trackerSince, [7], options.trackerSince]);
      for (const { sql, bindings } of calls) {
         expect(sql).to.include('AND xe.entity_id=?');
         expect(sql).to.include("CASE WHEN t.job_description ~ '^[0-9]{4}'");
         expect(sql.match(/\?/g)).to.have.length(bindings.length);
      }
   });

   it('reads the statements\' activation boundary as a bound parameter', async () => {
      const calls = [];
      await queries.loadStatements({ raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } }, 9001, [7], { entityId: 1, since: '2026-11-01 00:00:00' });
      expect(calls[0].sql).to.include('WHEN b.since IS NULL THEN true WHEN i.created_at IS NOT NULL THEN i.created_at >= b.since');
      expect(calls[0].sql).to.include('FROM (SELECT ?::timestamp AS since) b) AS after_activation');
      expect(calls[0].bindings).to.deep.equal(['2026-11-01 00:00:00', 9001, [7], 1]);
      // The frozen issue figures the timeline needs.
      for (const column of ['frozen_line_count', 'frozen_hours', 'frozen_credit_applied', 'folded_writeoffs', 'frozen_writeoff_total', 'frozen_job_writeoffs',
         'cutover_source', 'stamped_fractional_count']) expect(calls[0].sql).to.include(column);
      expect(calls[0].sql).to.include("s.payload->'writeOffs'->'writeOffRecords'");
      expect(calls[0].sql.match(/\?/g)).to.have.length(4); // no stray placeholder from a regex or operator
   });

   it('loads the held-credit applications that posted a linked payment, for the listed clients and business, in one query', async () => {
      const calls = [];
      const db = { raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [{ application_id: 21 }] }; } };
      expect(await queries.loadCreditApplications(db, 9001, [7, 7, 8], { entityId: 2 })).to.deep.equal([{ application_id: 21 }]);
      expect(calls).to.have.length(1);
      expect(calls[0].sql).to.include('FROM public.ar_applications a');
      expect(calls[0].sql).to.include('a.credit_id IS NOT NULL AND a.compatibility_payment_id IS NOT NULL');
      expect(calls[0].bindings).to.deep.equal([9001, [7, 8], 2]);
      expect(calls[0].sql.match(/\?/g)).to.have.length(3);
      expect(await queries.loadCreditApplications(db, 9001, [])).to.deep.equal([]);
   });

   it('loadActivation returns the recorded boundaries, none for an account without rows, and tolerates a database without migration 054', async () => {
      const ok = { raw: async () => ({ rows: [{ code: 'tracker_source_lost', activated_at: '2026-11-01 00:00:00' }] }) };
      expect(await queries.loadActivation(ok, 9001)).to.deep.equal({ tracker_source_lost: '2026-11-01 00:00:00' });
      expect(await queries.loadActivation({ raw: async () => ({ rows: [] }) }, 9001)).to.deep.equal({});
      const missing = { raw: async () => { const e = new Error('relation "client_integrity_activation" does not exist'); e.code = '42P01'; throw e; } };
      expect(await queries.loadActivation(missing, 9001)).to.equal(null); // not installed: a different answer from "no boundary"
      const broken = { raw: async () => { throw new Error('connection reset'); } };
      let thrown = null; try { await queries.loadActivation(broken, 9001); } catch (e) { thrown = e; }
      expect(thrown && thrown.message).to.equal('connection reset');
   });

   it('a legacy statement without frozen evidence is history before 054 is installed, but a defect in an account with no boundary after it', async () => {
      // What the SQL computes for a statement row with no boundary bound: WHEN since IS NULL THEN true.
      const legacyRow = statement({ total_charges: 400, stamped_line_count: 2, stamped_lines_total: 400, after_activation: true });
      const trackerRow = line({ transaction_id: 3, after_branch: true, tracker_link_entry_ids: [501], source_timesheet_entry_id: null });
      const db = rows => ({ raw: async () => ({ rows }) });
      // Before installation (loadActivation null): both loaders mark every row as history.
      const before = await queries.loadStatements(db([legacyRow]), 9001, [7], { since: null, installed: false });
      expect(before.map(s => s.after_activation)).to.deep.equal([false]);
      expect(logic.statementGaps({ statements: before, lines: [] })).to.deep.equal([]);
      expect(logic.detectStatementLinesMismatch({ statements: before, lines: [] })).to.deep.equal([]);
      const beforeLines = await queries.loadLines(db([trackerRow]), 9001, [7], { period: 'any', installed: false });
      expect(checks.trackerSourceFailure(beforeLines)).to.equal(null);
      // After installation, an account with no boundary row ({}): the same statement must carry its issue record.
      const after = await queries.loadStatements(db([legacyRow]), 9001, [7], { since: null });
      expect(logic.statementGaps({ statements: after, lines: [] }).map(g => [g.kind, g.reason])).to.deep.equal([['mismatch', 'missing_issue']]);
      expect(checks.trackerSourceFailure(await queries.loadLines(db([trackerRow]), 9001, [7], { period: 'any' }))).to.deep.equal({ transactionIds: [3], count: 1 });
   });
});

// One client in one business through the real explainScope (dummy rows only).
const entityOne = { billing_entity_id: 1, name: 'Main business' };
const emptyRows = () => ({ invoices: [], payments: [], writeoffs: [], transactions: [], retainers: [], retainerEvents: [], corrections: [] });
const explainOne = (lines, extra = {}) => explainService.explainScope({ customer: { customer_id: 7, display_name: 'Dummy Client' }, entity: entityOne,
   rows: emptyRows(), lines, statements: [], drafts: [], legacyGate: false, engine: null, ...extra });

describe('explainer: priced like Create invoices, diagnosed like the guard', () => {
   const period = { billingDate: '2026-11-28', workThroughDate: '2026-11-28' };
   const facts = { transaction_date: '2026-11-10', priced_job: true, recurring: false, skipped: false };

   it('marks in_period through the business-scoped customer_jobs view, while the diagnostic load keeps every line', async () => {
      const calls = [];
      await queries.loadLines({ raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } }, 9001, [7],
         { entityId: 1, period: 'any', pricePeriod: period });
      const { sql } = calls[0];
      const marker = sql.slice(0, sql.indexOf('AS in_period'));
      expect(marker).to.include('FROM customer_jobs jj');     // the view invoice-service prices through
      expect(marker).to.not.include('public.customer_jobs');
      expect(sql).to.include('OR true)');                       // nothing is dropped from the diagnostic load
      expect(queries.eligibility(period).sql).to.include('FROM public.customer_jobs jj'); // diagnostics keep the unscoped table
   });

   it('a line on another business\'s job: out of the "now" total like Create invoices, yet shown with its fix and caught by the guard', () => {
      const priced = queries.eligibility(period, { jobs: 'customer_jobs' }).test;
      expect(priced({ ...facts, job_visible: false })).to.equal(false); // the scoped view hides the job: Create invoices cannot price it
      expect(priced({ ...facts, job_visible: true })).to.equal(true);
      expect(queries.eligibility('any').test({ ...facts, job_visible: false })).to.equal(true);
      const lines = [line({ transaction_id: 1, total_transaction: 50, job_entity_id: 2, in_period: priced({ ...facts, job_visible: false }) }),
         line({ transaction_id: 2, total_transaction: 30, job_entity_id: 1, in_period: priced({ ...facts, job_visible: true }) })];
      const part = explainOne(lines);
      expect(part.unbilled).to.deep.equal({ lines: 1, hours: 1, amount: 30 }); // what Create invoices prices for this business
      const issue = part.issues.find(i => i.code === 'wrong_business_job');
      expect(issue.refs).to.deep.equal([{ kind: 'transaction', id: 1 }]);
      expect(issue.suggestedFix.action).to.equal('move_to_allowed_job');
      const guard = checks.evaluate({ engine: { invoiceTotal: 30, preCreditTotal: 30, outstanding: 0 }, audit: { totals: { audit_balance: 30, outstanding_invoices: 0 } },
         ar: 0, lines, statements: [] });
      expect(guard.failures.map(f => f.code)).to.deep.equal(['unbilled_wrong_business_job']);
   });

   it('the pre-bill grid applies the pricing view per line: a foreign-owned job raises no chip, yet the line shows in Explain and fails the guard', async () => {
      // Line 1 is entered for business 1 on business 2's job; line 2 sits on a shared job (no stored business).
      const store = [line({ transaction_id: 1, total_transaction: 50, job_entity_id: 2, job_visible: false }),
         line({ transaction_id: 2, total_transaction: 30, job_entity_id: null, job_visible: true })];
      const perLine = queries.eligibility(period, { lineBusiness: true });
      expect(perLine.test({ ...facts, job_visible: false })).to.equal(false);
      expect(perLine.test({ ...facts, job_visible: true })).to.equal(true);
      // The batched grid query spans every business, so the rule is stated per line inside it.
      const calls = [];
      const db = { raw: async (sql, bindings) => {
         calls.push({ sql, bindings });
         // The lines query returns what its SQL selects: the lines whose job the line's own business can see.
         return { rows: calls.length === 1 ? store.filter(l => perLine.test({ ...facts, job_visible: l.job_visible })) : [] };
      } };
      const rows = [{ customer_id: 7, billing_entity_id: 1, lastWorkThrough: '2026-10-31', openDraftId: null }];
      const loaded = await queries.loadPreBillRows(db, 9001, rows, { period });
      expect(calls).to.have.length(2);
      // Set-based: the job's stored business (non-null here, so it is its effective business) against the line's
      // effective business, computed from the same sidecars public.ds2_effective_entity reads (migration 037).
      expect(calls[0].sql).to.include('jj.billing_entity_id IS NULL OR jj.billing_entity_id = xe.entity_id');
      expect(calls[0].sql).to.include('CROSS JOIN LATERAL (SELECT COALESCE(x.billing_entity_id, xe_s.billing_entity_id, xe_a.billing_entity_id, xe_r.billing_entity_id) AS entity_id) xe');
      for (const sidecar of ['public.legacy_billing_scopes xe_s', 'public.legacy_financial_entity_attributions xe_a',
         'public.billing_entity_reviews xe_v JOIN public.billing_entity_resolutions xe_r']) expect(calls[0].sql).to.include(sidecar);
      expect(calls[0].sql).to.include('FROM public.customer_jobs jj');
      expect(loaded.lines.map(l => l.transaction_id)).to.deep.equal([2]);
      expect(logic.preBillChecks({ rows, ...loaded }).get('7:1')).to.deep.equal({ count: 0, codes: [] });
      // Without the per-line rule the same rows would have raised the chip.
      expect(logic.preBillChecks({ rows, lines: store }).get('7:1').codes).to.include('wrong_business_job');
      // Explain (unfiltered diagnostic load, priced through the scoped view) still shows line 1 with its fix, off the next statement...
      const explained = explainOne(store.map(l => ({ ...l, in_period: perLine.test({ ...facts, job_visible: l.job_visible }) })));
      const issue = explained.issues.find(i => i.code === 'wrong_business_job');
      expect(issue.refs).to.deep.equal([{ kind: 'transaction', id: 1 }]);
      expect(issue).to.include({ affectsNextStatement: false });
      expect(issue.nextStatement).to.deep.equal({ lines: 0, amount: 0 });
      expect(explained.unbilled).to.deep.equal({ lines: 1, hours: 1, amount: 30 });
      // ...and the guard, which loads every line, fails on it.
      const guard = checks.evaluate({ engine: { invoiceTotal: 30, preCreditTotal: 30, outstanding: 0 }, audit: { totals: { audit_balance: 30, outstanding_invoices: 0 } },
         ar: 0, lines: store, statements: [] });
      expect(guard.failures.map(f => f.code)).to.deep.equal(['unbilled_wrong_business_job']);
      expect(guard.failures[0].detail.transactionIds).to.deep.equal([1]);
   });
});

describe('explainer: the audit balance covers the same billing period as Create invoices', () => {
   // $100 of work through the cutoff, $40 of ordinary work after it and a $25 recurring fee after it (bills by due date).
   const period = { billingDate: '2026-11-28', workThroughDate: '2026-11-20' };
   const audited = (id, total, date, extra = {}) => ({ transaction_id: id, customer_id: 7, billing_entity_id: 1, customer_invoice_id: null, customer_job_id: 50,
      is_transaction_billable: true, total_transaction: total, transaction_date: date, recurring_occurrence_id: null, ...extra });
   const rows = () => ({ ...emptyRows(), transactions: [audited(1, 100, '2026-11-20'), audited(2, 40, '2026-11-25'),
      audited(3, 25, '2026-11-25', { customer_job_id: 51, recurring_occurrence_id: 9 })] });
   const lines = [line({ transaction_id: 1, total_transaction: 100, transaction_date: '2026-11-20', in_period: true }),
      line({ transaction_id: 2, total_transaction: 40, transaction_date: '2026-11-25', in_period: false }),
      line({ transaction_id: 3, customer_job_id: 51, total_transaction: 25, transaction_date: '2026-11-25', in_period: true })];
   const nowOf = engine => {
      const part = explainOne(lines, { rows: rows(), period, engine });
      const body = explainService.assemble({ customer: { customer_id: 7, display_name: 'Dummy Client' }, customerId: 7, parts: [{ entity: entityOne, ...part }] });
      return body.timeline[body.timeline.length - 1];
   };

   it('agrees with the grid\'s $125 when the engine prices the work-through date', () => {
      const now = nowOf({ invoiceTotal: 125, preCreditTotal: 125, outstanding: 0, heldCreditAvailable: 0, heldCreditApplied: 0 });
      expect(now).to.include({ balance: 125, preCreditBalance: 125, auditBalance: 125, agrees: true, balanceSource: 'engine' });
      expect(now.unbilled).to.deep.equal({ lines: 2, hours: 2, amount: 125 });
   });

   it('falls back to the $125 audit balance for the same period, not $165, when pricing fails', () => {
      const now = nowOf(null);
      expect(now).to.include({ balance: 125, auditBalance: 125, balanceSource: 'audit' });
      expect(now).to.not.have.property('agrees');
   });

   it('compares the stored calendar date with the cutoff in a positive-offset timezone ($40 dated the day after stays out)', async () => {
      // The audit loader reads the date as Postgres stores it, next to the Date node-postgres builds.
      const raws = [];
      const chain = { select: (...a) => { a.forEach(x => x && x.sql && raws.push(x.sql)); return chain; }, where: () => chain, orderBy: async () => [] };
      await auditSvc.getTransactions(Object.assign(() => chain, { raw: sql => ({ sql }) }), 9001, 7);
      expect(raws).to.include('customer_transactions.transaction_date::text AS transaction_day');
      const tz = process.env.TZ;
      process.env.TZ = 'Asia/Tokyo';
      try {
         // node-postgres hands a date column back as local midnight: November 21 in Tokyo is 2026-11-20T15:00Z.
         const pg = (id, total, y, m, d, extra) => audited(id, total, new Date(y, m - 1, d), { transaction_day: `${y}-${m}-${d}`, ...extra });
         const tokyoRows = { ...emptyRows(), transactions: [pg(1, 100, 2026, 11, 20), pg(2, 40, 2026, 11, 21),
            pg(3, 25, 2026, 11, 21, { customer_job_id: 51, recurring_occurrence_id: 9 })] };
         expect(auditCustomerLedger({ customer: { customer_id: 7 }, ...tokyoRows, ...period }).totals.audit_balance).to.equal(125);
         const now = (engine) => {
            const part = explainOne(lines, { rows: tokyoRows, period, engine });
            const body = explainService.assemble({ customer: { customer_id: 7, display_name: 'Dummy Client' }, customerId: 7, parts: [{ entity: entityOne, ...part }] });
            return body.timeline[body.timeline.length - 1];
         };
         expect(now({ invoiceTotal: 125, preCreditTotal: 125, outstanding: 0, heldCreditAvailable: 0, heldCreditApplied: 0 })).to.include({ auditBalance: 125, agrees: true });
         expect(now(null)).to.include({ balance: 125, auditBalance: 125, balanceSource: 'audit' });
      } finally {
         if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
      }
   });
});

describe('explainer: what affects the next statement is decided from every line, not the listed refs', () => {
   const refused = (id, o = {}) => line({ transaction_id: id, total_transaction: 10, rule_reasons: ['Unlisted work'], ...o });

   it('26 refused lines all dated after the cutoff do not affect the next statement, although only 25 are listed', () => {
      const future = Array.from({ length: 26 }, (_, i) => refused(i + 1, { in_period: false, transaction_date: '2026-12-15' }));
      const issue = explainOne(future).issues.find(i => i.code === 'unbilled_not_billable_type');
      expect(issue.refs).to.have.length(25);
      expect(issue.refCount).to.equal(26);
      expect(issue).to.include({ affectsNextStatement: false, outsidePeriod: true, amount: 260 });
      expect(issue.nextStatement).to.deep.equal({ lines: 0, amount: 0 });
      // The wording comes from the same split: it never says the $260 goes on the next statement.
      expect(issue.explanation).to.not.include('would go on the next statement');
      expect(issue.explanation).to.include('are not on the next statement').and.to.include('$260.00 in all, billed later');
   });

   it('a group spanning the cutoff affects the next statement and counts only its in-period lines, even past the display cap', () => {
      const lines = [...Array.from({ length: 26 }, (_, i) => refused(i + 1, { in_period: false })),
         refused(27, { total_transaction: 40, in_period: true }), refused(28, { total_transaction: 2.5, in_period: true })];
      const issue = explainOne(lines).issues.find(i => i.code === 'unbilled_not_billable_type');
      expect(issue.refs.map(r => r.id)).to.not.include(27);
      expect(issue).to.include({ affectsNextStatement: true, amount: 302.5 });
      expect(issue).to.not.have.property('outsidePeriod');
      expect(issue.nextStatement).to.deep.equal({ lines: 2, amount: 42.5 });
      expect(issue.explanation).to.include('include 2 that would go on the next statement ($42.50); the other 26 ($260.00) would not be priced');
      expect(issue.explanation).to.not.include('$302.50');
      // A group wholly in the period still quotes its full amount as the next statement's.
      const inPeriod = explainOne([refused(1, { in_period: true }), refused(2)]).issues.find(i => i.code === 'unbilled_not_billable_type');
      expect(inPeriod.explanation).to.include('These lines would go on the next statement ($20.00)');
      expect(inPeriod.nextStatement).to.deep.equal({ lines: 2, amount: 20 });
   });

   it('a wrong-business group outside the period is not described as going on the next statement', () => {
      const issue = explainOne([line({ transaction_id: 1, total_transaction: 50, job_entity_id: 2, in_period: false })]).issues.find(i => i.code === 'wrong_business_job');
      expect(issue).to.include({ affectsNextStatement: false, outsidePeriod: true });
      expect(issue.explanation).to.include('are not on the next statement').and.to.not.include('would go on the next statement');
   });

   it('keeps the full line group off the JSON answer', () => {
      const [issue] = explainOne([refused(1)]).issues;
      expect(JSON.parse(JSON.stringify(issue))).to.not.have.property('groupLines');
   });
});

describe('explainer: open domino-guard flags', () => {
   const flag = o => ({ flag_id: 4, account_id: 9001, billing_entity_id: 1, customer_id: 7, code: 'tracker_source_lost',
      detail: JSON.stringify({ transactionIds: [11, 12], count: 2 }), detected_at: '2026-11-27T10:00:00Z', ...o });

   // A tracker posting created after the boundary: proven by tracker entry `entry`, and naming `source` now.
   const tracked = (id, entry, source) => line({ transaction_id: id, after_branch: true, tracker_link_entry_ids: [entry], source_timesheet_entry_id: source });

   it('shows a tracker_source_lost flag, the only thing wrong, with its lines and an actionable fix', () => {
      const part = explainOne([tracked(11, 501, null), tracked(12, 502, null)], { openFlags: [flag(), flag({ flag_id: 5, billing_entity_id: 2 })] });
      expect(part.issues).to.have.length(1); // the other business's flag belongs to that business
      const [issue] = part.issues;
      expect(issue).to.include({ code: 'integrity_flag', severity: 'money', customerId: 7, entityId: 1 });
      expect(issue.flag).to.deep.equal({ flagId: 4, code: 'tracker_source_lost', detectedAt: '2026-11-27T10:00:00Z',
         detectedRefs: [{ kind: 'transaction', id: 11 }, { kind: 'transaction', id: 12 }] });
      expect(issue.refs).to.deep.equal([{ kind: 'integrity_flag', id: 4 }, { kind: 'transaction', id: 11 }, { kind: 'transaction', id: 12 }]);
      expect(issue.title).to.match(/^Billing is blocked: tracker work lost the link/);
      expect(issue.explanation).to.match(/2 line\(s\) created from the time tracker/).and.to.match(/admin acknowledges it with a reason/);
      expect(issue.suggestedFix.action).to.equal('review_and_acknowledge');
      expect(decodeURIComponent(issue.suggestedFix.route)).to.include('transactionIds=11,12');
   });

   it('points a tracker_source_lost flag at a repair the system supports: review the entries, then an admin acknowledges', () => {
      // migration 046 refuses any change to a posting's source_timesheet_entry_id ("Work source is immutable"),
      // so "re-link it in Billing Review" cannot succeed and must not be offered.
      const fs = require('fs'), path = require('path');
      const m046 = fs.readFileSync(path.join(__dirname, '../../../migrations/046.reviewed_work_cost_snapshots.sql'), 'utf8');
      expect(m046).to.include("NEW.source_timesheet_entry_id IS DISTINCT FROM OLD.source_timesheet_entry_id THEN RAISE EXCEPTION 'Work source is immutable'");
      const [issue] = explainOne([tracked(11, 501, null)], { openFlags: [flag({ detail: JSON.stringify({ transactionIds: [11], count: 1 }) })],
         requester: { accountId: 9001, userId: 3 } }).issues;
      const fix = issue.suggestedFix;
      expect(fix.action).to.equal('review_and_acknowledge');
      expect(fix.action).to.not.match(/restore|relink|re_link/);
      expect(fix.route.split('?')[0]).to.equal('/work-entries');          // the client's work entries, filtered to the lines
      expect(fix.route).to.not.include('/billing-review');
      expect(decodeURIComponent(fix.route)).to.include('customerId=7').and.to.include('transactionIds=11');
      expect(fix.label).to.match(/cannot be re-attached/).and.to.match(/admin acknowledges the flag with a reason \(admin only\)/);
      expect(fix.label).to.not.match(/^Re-link/);
      // The acknowledgement named on the card is this flag's, on the admin-only route the router registers, with the
      // requester's account and user ids filled in.
      expect(fix.acknowledge).to.deep.equal({ method: 'POST', route: '/accountAudit/flags/4/acknowledge/9001/3', adminOnly: true });
      const explainRouter = require('../../../src/endpoints/accountAudit/explain/explain-router');
      // Routable: under the /accountAudit mount (app.js), a POST route of the router matches the advertised URL.
      expect(fix.acknowledge.route.startsWith('/accountAudit/')).to.equal(true);
      const routed = fix.acknowledge.route.slice('/accountAudit'.length);
      const ack = explainRouter.stack.find(l => l.route && l.route.methods.post && l.match(routed));
      expect(ack, `POST ${routed} is routable`).to.not.equal(undefined);
      expect(ack.route.path).to.equal('/flags/:flagId/acknowledge/:accountID/:userID');
      expect(ack.params).to.deep.equal({ flagId: '4', accountID: '9001', userID: '3' });
      expect(ack.route.stack.map(s => s.handle.allowedRoles).filter(Boolean)[0]).to.deep.equal(['admin', 'super admin']);
      // Without the requester's ids no route is advertised rather than one the router cannot match.
      const [anonymous] = explainOne([tracked(11, 501, null)], { openFlags: [flag({ detail: JSON.stringify({ transactionIds: [11], count: 1 }) })] }).issues;
      expect(anonymous.suggestedFix).to.not.have.property('acknowledge');
      expect(logic.FIX).to.not.have.property('restoreTrackerSource');
   });

   it('a continuously open tracker flag whose failing line changed points at the line failing now, keeping the original as history', () => {
      // Opened for line 11. Since then 11 was re-linked to its entry, and 12 lost its source: the flag never closed.
      const opened = flag({ detail: JSON.stringify({ transactionIds: [11], count: 1 }) });
      const [issue] = explainOne([tracked(11, 501, 501), tracked(12, 502, null)], { openFlags: [opened] }).issues;
      expect(issue.refs).to.deep.equal([{ kind: 'integrity_flag', id: 4 }, { kind: 'transaction', id: 12 }]);
      expect(issue.suggestedFix.action).to.equal('review_and_acknowledge');
      expect(decodeURIComponent(issue.suggestedFix.route)).to.include('transactionIds=12').and.to.not.include('11');
      expect(issue.explanation).to.match(/^1 line\(s\) created from the time tracker/);
      expect(issue.flag.detectedRefs).to.deep.equal([{ kind: 'transaction', id: 11 }]);
      // The guard, from the same rows, still fails on 12 alone.
      expect(checks.trackerSourceFailure([tracked(11, 501, 501), tracked(12, 502, null)])).to.deep.equal({ transactionIds: [12], count: 1 });
      // Once 12 is re-linked too, nothing is left to fix: the card says the next check clears the flag.
      const [done] = explainOne([tracked(11, 501, 501), tracked(12, 502, 502)], { openFlags: [opened] }).issues;
      expect(done.refs).to.deep.equal([{ kind: 'integrity_flag', id: 4 }]);
      expect(done.suggestedFix).to.include({ action: 'await_integrity_check', route: null });
      expect(done.explanation).to.match(/^When this flag was opened: 1 line\(s\)/).and.to.include('no longer fail');
      expect(done.flag.detectedRefs).to.deep.equal([{ kind: 'transaction', id: 11 }]);
   });

   it('maps every guard code to a fix, and an unknown code to Explain', () => {
      const scope = { customerId: 7, entityId: 1 };
      const issues = logic.mapOpenFlags([
         flag({ flag_id: 1, code: 'three_view_drift', detail: { diffs: { engine_vs_audit: -50, ar_vs_engine: 0 } } }),
         flag({ flag_id: 2, code: 'unbilled_wrong_business_job', detail: { transactionIds: [3], count: 1, amount: 75 } }),
         flag({ flag_id: 3, code: 'statement_lines_mismatch', detail: { statements: [{ invoiceId: 9, number: 'INV-9', gap: 12.5 }], count: 1 } }),
         flag({ flag_id: 4, code: 'some_future_check', detail: {} }),
         flag({ flag_id: 6, resolved_at: new Date() })], scope);
      expect(issues.map(i => [i.flag.code, i.suggestedFix.action, i.amount])).to.deep.equal([
         ['three_view_drift', 'open_account_audit', 50], ['unbilled_wrong_business_job', 'move_to_allowed_job', 75],
         ['statement_lines_mismatch', 'accountant_review', 12.5], ['some_future_check', 'explain', 0]]);
      expect(issues[2].refs).to.deep.equal([{ kind: 'integrity_flag', id: 3 }, { kind: 'invoice', id: 9 }]);
   });

   describe('explain() reads them for the client', () => {
      const balances = require('../../../src/endpoints/payments/receipt-balances');
      const createInvoiceQueries = require('../../../src/endpoints/invoice/createInvoice/createInvoiceQueries');
      const getters = ['getInvoices', 'getPayments', 'getWriteoffs', 'getTransactions', 'getRetainers', 'getRetainerEvents', 'getCorrections'];
      const saved = {};
      beforeEach(() => {
         for (const g of getters) { saved[g] = auditSvc[g]; auditSvc[g] = async () => []; }
         Object.assign(saved, { loadLines: queries.loadLines, loadStatements: queries.loadStatements, loadCreditApplications: queries.loadCreditApplications,
            readMany: balances.readMany, fetchInitialQueryItems: createInvoiceQueries.fetchInitialQueryItems, warn: console.warn });
         queries.loadLines = async () => [];
         queries.loadStatements = async () => [];
         queries.loadCreditApplications = async () => [];
         balances.readMany = async () => ({});
         createInvoiceQueries.fetchInitialQueryItems = async () => { throw new Error('no pricing engine in this unit test'); };
         console.warn = () => {};
      });
      afterEach(() => {
         for (const g of getters) auditSvc[g] = saved[g];
         Object.assign(queries, { loadLines: saved.loadLines, loadStatements: saved.loadStatements, loadCreditApplications: saved.loadCreditApplications });
         balances.readMany = saved.readMany;
         createInvoiceQueries.fetchInitialQueryItems = saved.fetchInitialQueryItems;
         console.warn = saved.warn;
      });

      it('a client whose only problem is a tracker_source_lost flag gets it as an issue in the answer', async () => {
         const db = buildStubDb({
            'public.billing_entities': [{ account_id: 9001, billing_entity_id: 1, name: 'Main business', is_default: true },
               { account_id: 9001, billing_entity_id: 2, name: 'Second business', is_default: false }],
            customers: [{ account_id: 9001, customer_id: 7, display_name: 'Dummy Client' }],
            statement_drafts: [],
            client_integrity_flags: [flag(), flag({ flag_id: 8, customer_id: 8 }), flag({ flag_id: 9, resolved_at: new Date(), resolution_reason: 'Reviewed' })]
         });
         const body = await explainService.explain(db, 9001, 7);
         expect(body.issues.map(i => [i.code, i.flag && i.flag.flagId, i.entityName])).to.deep.equal([['integrity_flag', 4, 'Main business']]);
         expect(body.summary).to.deep.equal({ issues: 1, money: 1 });
      });

      it('judges a pending bill-day write-off by the same legacy-gate setting as the grid: with the switch on, both count it for the next statement', async () => {
         const savedGate = process.env.BILLING_LEGACY_WRITEOFF_GATE;
         // INV-1 netted a $50 write-off entered on its bill day before it was created; no statement follows yet.
         const billDay = { writeoff_id: 9, customer_id: 7, billing_entity_id: 1, customer_invoice_id: null, writeoff_date: '2026-09-30', writeoff_amount: -50,
            created_at: '2026-09-30 09:00:00', created_at_exact: '2026-09-30 09:00:00.000000' };
         const newest = statement({ total_write_offs: 50 });
         const gridRows = [{ customer_id: 7, billing_entity_id: 1, lastWorkThrough: '2026-09-30', openDraftId: null }];
         // The grid's two queries: no unbilled lines, and INV-1 with its bill-day write-off.
         const gridDb = { raw: async sql => ({ rows: sql.includes('jsonb_to_recordset') ? [{ customer_id: 7, entity_id: 1, customer_invoice_id: 1, invoice_number: 'INV-1',
            invoice_date: '2026-09-30', end_date: '2026-09-30', created_at_exact: newest.created_at_exact, total_charges: 0, total_write_offs: 50, stamped_lines_total: 0,
            billday: [{ writeoff_id: 9, writeoff_amount: -50, writeoff_date: '2026-09-30', created_at_exact: billDay.created_at_exact }] }] : [] }) };
         auditSvc.getWriteoffs = async () => [billDay];
         queries.loadStatements = async () => [newest];
         const db = buildStubDb({ 'public.billing_entities': [{ account_id: 9001, billing_entity_id: 1, name: 'Main business', is_default: true }],
            customers: [{ account_id: 9001, customer_id: 7, display_name: 'Dummy Client' }], statement_drafts: [], client_integrity_flags: [] });
         const both = async () => {
            const grid = (await explainService.preBillChecks(gridDb, 9001, gridRows)).get('7:1');
            const issue = (await explainService.explain(db, 9001, 7)).issues.find(i => i.code === 'billday_writeoff_double_credit');
            return { grid: grid.codes.includes('billday_writeoff_double_credit'), explain: issue.affectsNextStatement, severity: issue.severity, says: issue.explanation };
         };
         const intro = '1 write-off(s) entered on 2026-09-30 before INV-1 was created are netted into it. ';
         try {
            process.env.BILLING_LEGACY_WRITEOFF_GATE = 'true';
            expect(await both()).to.deep.equal({ grid: true, explain: true, severity: 'money',
               says: `${intro}This deployment still uses the old write-off gate, so the next statement will credit $50.00 again unless it is corrected.` });
            delete process.env.BILLING_LEGACY_WRITEOFF_GATE;
            expect(await both()).to.deep.equal({ grid: false, explain: false, severity: 'info',
               says: `${intro}The current engine will not credit them again; a pre-fix engine would.` });
         } finally {
            if (savedGate === undefined) delete process.env.BILLING_LEGACY_WRITEOFF_GATE; else process.env.BILLING_LEGACY_WRITEOFF_GATE = savedGate;
         }
      });

      it('tells the loaders whether the activation table exists: none means every row is history, an empty answer means every row counts', async () => {
         const db = buildStubDb({ 'public.billing_entities': [{ account_id: 9001, billing_entity_id: 1, name: 'Main business', is_default: true }],
            customers: [{ account_id: 9001, customer_id: 7, display_name: 'Dummy Client' }], statement_drafts: [], client_integrity_flags: [] });
         const seen = [];
         const originalActivation = queries.loadActivation;
         queries.loadStatements = async (trx, account, ids, options) => { seen.push(['statements', options.installed]); return []; };
         queries.loadLines = async (trx, account, ids, options) => { seen.push(['lines', options.installed]); return []; };
         try {
            queries.loadActivation = async () => null;
            await explainService.explain(db, 9001, 7);
            queries.loadActivation = async () => ({});
            await explainService.explain(db, 9001, 7);
         } finally { queries.loadActivation = originalActivation; }
         expect(seen.filter(([k]) => k === 'statements').map(([, v]) => v)).to.deep.equal([false, true]);
         expect(seen.filter(([k]) => k === 'lines').map(([, v]) => v)).to.deep.equal([false, true]);
      });

      it('prices the grid\'s work-through date through the route: ordinary work after the cutoff is out, a recurring fee before billing day is in, and the engine gets the same period', async () => {
         const express = require('express'), request = require('supertest');
         const explainRouter = require('../../../src/endpoints/accountAudit/explain/explain-router');
         const { billingDateToday } = require('../../../src/endpoints/invoice/billingDate');
         const billingDate = billingDateToday();
         const shift = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
         const cutoff = shift(billingDate, -5), between = shift(billingDate, -2);
         const work = [line({ transaction_id: 1, total_transaction: 100, transaction_date: cutoff }),
            line({ transaction_id: 2, total_transaction: 40, transaction_date: between }),                    // ordinary work after the cutoff
            line({ transaction_id: 3, total_transaction: 25, transaction_date: between, recurring: true })];  // a recurring fee after the cutoff
         const seen = { pricePeriod: [], engine: [] };
         // The loader marks in_period with the very rule its SQL states, for the period it was given.
         queries.loadLines = async (trx, account, ids, options) => {
            seen.pricePeriod.push(options.pricePeriod);
            const priced = queries.eligibility(options.pricePeriod).test;
            return work.map(l => ({ ...l, in_period: priced({ priced_job: true, skipped: false, ...l, recurring: l.recurring === true }) }));
         };
         createInvoiceQueries.fetchInitialQueryItems = async (db, map, accountId, options) => { seen.engine.push(options); throw new Error('no pricing engine in this unit test'); };
         const db = buildStubDb({ 'public.billing_entities': [{ account_id: 9001, billing_entity_id: 1, name: 'Main business', is_default: true }],
            customers: [{ account_id: 9001, customer_id: 7, display_name: 'Dummy Client' }], statement_drafts: [], client_integrity_flags: [] });
         const route = '/explain/:customerID/:accountID/:userID';
         const layer = explainRouter.stack.find(l => l.route && l.route.path === route && l.route.methods.get);
         const app = express();
         app.set('db', db);
         app.get(route, layer.route.stack[layer.route.stack.length - 1].handle);
         const nowOf = res => res.body.timeline[res.body.timeline.length - 1];

         const cut = await request(app).get(`/explain/7/9001/3?workThroughDate=${cutoff}`);
         expect(cut.status).to.equal(200);
         expect(nowOf(cut).unbilled).to.deep.equal({ lines: 2, hours: 2, amount: 125 }); // $100 at the cutoff + the $25 fee; not the $40
         expect(seen.pricePeriod).to.deep.equal([{ billingDate, workThroughDate: cutoff }]);
         expect(seen.engine.map(o => [o.billingDate, o.workThroughDate])).to.deep.equal([[billingDate, cutoff]]);

         // Without a cutoff the grid prices through the billing date: everything is on the next statement.
         const plain = await request(app).get('/explain/7/9001/3');
         expect(plain.status).to.equal(200);
         expect(nowOf(plain).unbilled.amount).to.equal(165);
         expect(seen.pricePeriod[1]).to.deep.equal({ billingDate, workThroughDate: billingDate });
         expect(seen.engine[1]).to.include({ billingDate, workThroughDate: billingDate });

         // Validated like the grid: a date after the billing date, or not a date, is refused.
         expect((await request(app).get(`/explain/7/9001/3?workThroughDate=${shift(billingDate, 1)}`)).status).to.equal(400);
         expect((await request(app).get('/explain/7/9001/3?workThroughDate=yesterday')).status).to.equal(400);
         expect(seen.pricePeriod).to.have.length(2);
      });
   });
});
