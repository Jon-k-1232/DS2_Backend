const { buildFakeDb } = require('./_fakeDb');
const shared = require('../../../src/endpoints/transactions/sharedTransactionFunctions');
const transactionsService = require('../../../src/endpoints/transactions/transactions-service');
const aiCategoryTrainingService = require('../../../src/endpoints/aiIntegration/ai-category-training-service');

const baseJob = () => ({
   customer_job_id: 501,
   account_id: 1,
   customer_id: 100,
   parent_job_id: null,
   current_job_total: 0,
   is_job_complete: false,
   is_billable: true,
   is_quote: false,
   job_status: null,
   job_type_id: 1,
   job_quote_amount: 0,
   agreed_job_amount: 0,
   created_by_user_id: 21,
   notes: null
});

const otherCustomerJob = () => ({ customer_job_id: 601, account_id: 1, customer_id: 200, parent_job_id: null, current_job_total: 0 });

// The ledger lock (SELECT … FOR UPDATE on the customer row) needs the customers.
const baseCustomers = () => [
   { customer_id: 100, account_id: 1 },
   { customer_id: 200, account_id: 1 }
];

const baseTransactionPayload = overrides => ({
   accountID: 1,
   customerID: 100,
   customerJobID: 501,
   loggedForUserID: 21,
   selectedGeneralWorkDescriptionID: 7,
   detailedJobDescription: 'work',
   transactionDate: '2026-04-01',
   transactionType: 'charge',
   quantity: 1,
   unitCost: 100,
   totalTransaction: 100,
   isTransactionBillable: true,
   isInAdditionToMonthlyCharge: false,
   loggedByUserID: 21,
   note: '',
   ...overrides
});

const rejection = async promise => {
   try {
      await promise;
   } catch (e) {
      return e;
   }
   return null;
};

// A deep copy of every table, for "nothing was written" assertions.
const snapshotStore = db => structuredClone(db._store);

describe('sharedTransactionFunctions.assertJobBelongsToCustomer', () => {
   it('returns the job when it belongs to the given customer', async () => {
      const db = buildFakeDb({ customer_jobs: [baseJob()] });
      const job = await shared.assertJobBelongsToCustomer(db, 501, 100, 1);
      expect(job.customer_job_id).to.equal(501);
   });

   it('throws a clear error when the job belongs to a different customer', async () => {
      const db = buildFakeDb({ customer_jobs: [baseJob(), otherCustomerJob()] });
      let caught = null;
      try {
         await shared.assertJobBelongsToCustomer(db, 601, 100, 1);
      } catch (e) {
         caught = e;
      }
      expect(caught).to.be.an('error');
      expect(caught.message).to.match(/does not belong to this client/);
   });

   it('throws a clear error when the job does not exist', async () => {
      const db = buildFakeDb({ customer_jobs: [] });
      let caught = null;
      try {
         await shared.assertJobBelongsToCustomer(db, 999999, 100, 1);
      } catch (e) {
         caught = e;
      }
      expect(caught).to.be.an('error');
      expect(caught.message).to.match(/was not found/);
   });
});

describe('sharedTransactionFunctions.differenceBetweenOldAndNewTransaction', () => {
   const origTxn = () => ({
      transaction_id: 1,
      account_id: 1,
      customer_id: 100,
      customer_job_id: 501,
      total_transaction: 100,
      retainer_id: null,
      customer_invoice_id: null,
      transaction_date: '2026-04-01'
   });

   it('throws a clean "not found" Error (not a TypeError) when the transaction does not exist', async () => {
      const db = buildFakeDb({ customer_transactions: [origTxn()] });
      let caught = null;
      try {
         await shared.differenceBetweenOldAndNewTransaction(db, { account_id: 1, customer_id: 100, transaction_id: 999999, total_transaction: 50, customer_job_id: 501 });
      } catch (e) {
         caught = e;
      }
      expect(caught).to.be.an.instanceOf(Error);
      expect(caught).to.not.be.an.instanceOf(TypeError);
      expect(caught.message).to.match(/Transaction was not found/);
   });

   it('flags an amount change on the same job', async () => {
      const db = buildFakeDb({ customer_transactions: [origTxn()] });
      const diff = await shared.differenceBetweenOldAndNewTransaction(db, { account_id: 1, customer_id: 100, transaction_id: 1, total_transaction: 150, customer_job_id: 501 });
      expect(diff.areAmountsDifferent).to.equal(true);
      expect(diff.isJobDifferent).to.equal(false);
      expect(diff.transactionTotalDifference).to.equal(50);
      expect(diff.originalTransactionTotal).to.equal(100);
      expect(diff.updatedTransactionTotal).to.equal(150);
   });

   it('flags a job change even when the amount is identical (previously silently ignored)', async () => {
      const db = buildFakeDb({ customer_transactions: [origTxn()] });
      const diff = await shared.differenceBetweenOldAndNewTransaction(db, { account_id: 1, customer_id: 100, transaction_id: 1, total_transaction: 100, customer_job_id: 999 });
      expect(diff.areAmountsDifferent).to.equal(false);
      expect(diff.isJobDifferent).to.equal(true);
   });

   it('never reports isJobDifferent for a delete', async () => {
      const db = buildFakeDb({ customer_transactions: [origTxn()] });
      const diff = await shared.differenceBetweenOldAndNewTransaction(db, { account_id: 1, customer_id: 100, transaction_id: 1, total_transaction: 100, customer_job_id: 501 }, 'delete');
      expect(diff.isJobDifferent).to.equal(false);
      expect(diff.transactionTotalDifference).to.equal(-100);
   });
});

describe('sharedTransactionFunctions.updateRecentJobTotal', () => {
   it('throws a clean "not found" Error (not a TypeError) when the job does not exist', async () => {
      const db = buildFakeDb({ customer_jobs: [] });
      let caught = null;
      try {
         await shared.updateRecentJobTotal(db, 999999, 1, 50);
      } catch (e) {
         caught = e;
      }
      expect(caught).to.be.an.instanceOf(Error);
      expect(caught).to.not.be.an.instanceOf(TypeError);
      expect(caught.message).to.match(/Job was not found/);
   });

   it('sums existing job transactions plus the delta into a new version row', async () => {
      const db = buildFakeDb({
         customer_jobs: [baseJob()],
         customer_transactions: [
            { transaction_id: 1, account_id: 1, customer_job_id: 501, total_transaction: 40 },
            { transaction_id: 2, account_id: 1, customer_job_id: 501, total_transaction: 60 }
         ]
      });
      const updated = await shared.updateRecentJobTotal(db, 501, 1, 25);
      expect(updated.current_job_total).to.equal(125); // 40 + 60 + 25
      expect(updated.parent_job_id).to.equal(501); // root's own id becomes the family's parent_job_id
   });

   // A4-4 (2026-09 review round 4): the total must sum the WHOLE version
   // family, not just the one customerJobID passed in. A prior total change
   // appends a NEW customer_jobs row (parent_job_id = root); transactions
   // logged against an earlier version never move to the newest one.
   it('A4-4: sums the whole version family, not just the version id passed in — $50 on the root + $50 on a new version totals $100 on the newest version', async () => {
      const version2 = {
         customer_job_id: 502,
         account_id: 1,
         customer_id: 100,
         parent_job_id: 501,
         current_job_total: 50,
         is_job_complete: false,
         is_quote: false,
         job_status: null,
         job_type_id: 1,
         job_quote_amount: 0,
         agreed_job_amount: 0,
         created_by_user_id: 21,
         notes: null
      };
      const db = buildFakeDb({
         customer_jobs: [baseJob(), version2],
         // $50 already recorded against the ROOT (version 501). No
         // transaction has moved onto the newest version (502) yet.
         customer_transactions: [{ transaction_id: 1, account_id: 1, customer_job_id: 501, total_transaction: 50 }]
      });

      // A NEW $50 entry lands on the newest version (502): updateRecentJobTotal
      // is called with 502 and must still find the root's $50 — the whole
      // FAMILY, not just transactions already stamped with customer_job_id=502
      // (which is what the old getAllSpecificCustomerJobTransactions(…, 502)
      // call would have matched — none — undercounting the total by $50).
      const updated = await shared.updateRecentJobTotal(db, 502, 1, 50);
      expect(updated.current_job_total, 'family total: $50 already on the root plus the $50 new entry, not just the $50 new entry').to.equal(100);
      expect(updated.parent_job_id, 'new version rows always reference the true ROOT').to.equal(501);
   });

   // A3 (prod data check 2026-11-28): with { skipUnchanged: true } (create
   // paths only) a version row is written only when it would differ from the
   // current row: the total, or the business the entity trigger would stamp.
   // Every other column is copied from the current row.
   describe('no identical version rows', () => {
      const SKIP = { skipUnchanged: true };
      const twoLines = () => [
         { transaction_id: 1, account_id: 1, customer_job_id: 501, total_transaction: 40 },
         { transaction_id: 2, account_id: 1, customer_job_id: 501, total_transaction: 60 }
      ];

      it('inserts nothing and returns the current row when the recomputed total equals the stored total', async () => {
         // Postgres returns numeric(10,2) as a string.
         const db = buildFakeDb({ customer_jobs: [{ ...baseJob(), current_job_total: '100.00' }], customer_transactions: twoLines() });
         const before = snapshotStore(db);
         const result = await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
         expect(db._store, 'no job row written').to.deep.equal(before);
         expect(result.customer_job_id).to.equal(501);
         expect(Number(result.current_job_total)).to.equal(100);
      });

      it('without skipUnchanged (edit, delete, Billing Review, recurring edit/skip) an unchanged total still inserts exactly one row, as before', async () => {
         const db = buildFakeDb({ customer_jobs: [{ ...baseJob(), current_job_total: '100.00' }], customer_transactions: twoLines() });
         const result = await shared.updateRecentJobTotal(db, 501, 1, 0);
         expect(db._store.customer_jobs).to.have.lengthOf(2);
         expect(result).to.include({ customer_job_id: 502, parent_job_id: 501, current_job_total: 100 });
      });

      it('compares the newest version of the family, whichever family ID is passed', async () => {
         const version = { ...baseJob(), customer_job_id: 502, parent_job_id: 501, current_job_total: 100, created_at: new Date('2026-05-01T00:00:00Z') };
         const db = buildFakeDb({ customer_jobs: [baseJob(), version], customer_transactions: twoLines() });
         const before = snapshotStore(db);
         const viaRoot = await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
         const viaVersion = await shared.updateRecentJobTotal(db, 502, 1, 0, SKIP);
         expect(db._store).to.deep.equal(before);
         expect([viaRoot.customer_job_id, viaVersion.customer_job_id]).to.deep.equal([502, 502]);
      });

      it('ignores sub-cent float noise, as numeric(10,2) would store it', async () => {
         const db = buildFakeDb({
            customer_jobs: [{ ...baseJob(), current_job_total: '0.30' }],
            customer_transactions: [
               { transaction_id: 1, account_id: 1, customer_job_id: 501, total_transaction: 0.1 },
               { transaction_id: 2, account_id: 1, customer_job_id: 501, total_transaction: 0.2 }
            ]
         });
         await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
         expect(db._store.customer_jobs).to.have.lengthOf(1);
      });

      it('still inserts exactly one row when a zero-delta recompute corrects a stale stored total', async () => {
         const db = buildFakeDb({ customer_jobs: [{ ...baseJob(), current_job_total: '90.00' }], customer_transactions: twoLines() });
         const result = await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
         expect(db._store.customer_jobs).to.have.lengthOf(2);
         expect(result).to.include({ customer_job_id: 502, parent_job_id: 501, current_job_total: 100 });
      });

      it('treats a NULL stored total as a change (writes the computed $0)', async () => {
         const db = buildFakeDb({ customer_jobs: [{ ...baseJob(), current_job_total: null }], customer_transactions: [] });
         const result = await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
         expect(db._store.customer_jobs).to.have.lengthOf(2);
         expect(result.current_job_total).to.equal(0);
      });

      // The version row never copies billing_entity_id; the entity trigger
      // stamps it with app.billing_entity_id (migration 058:30). The job
      // register selects visible rows on that raw column (job-service.js:21).
      describe('business attribution', () => {
         const jobWith = billing_entity_id => buildFakeDb({ customer_jobs: [{ ...baseJob(), current_job_total: '100.00', billing_entity_id }], customer_transactions: twoLines() });

         it('equal totals on a shared (NULL) job used under business 7 insert exactly one version, stamped 7', async () => {
            const db = jobWith(null);
            db.setConfig('app.billing_entity_id', 7);
            const result = await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
            expect(db._store.customer_jobs).to.have.lengthOf(2);
            expect(result).to.include({ customer_job_id: 502, parent_job_id: 501, current_job_total: 100, billing_entity_id: 7 });
         });

         it('equal totals on a business-7 job with no business selected insert exactly one version (the new row would be NULL)', async () => {
            const db = jobWith(7);
            await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
            expect(db._store.customer_jobs).to.have.lengthOf(2);
            expect(db._store.customer_jobs[1].billing_entity_id ?? null, 'trigger leaves it NULL').to.equal(null);
         });

         it('equal totals skip when the stamp matches the stored business (7 under 7)', async () => {
            const db = jobWith(7);
            db.setConfig('app.billing_entity_id', 7);
            const before = snapshotStore(db);
            const result = await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
            expect(db._store).to.deep.equal(before);
            expect(result.customer_job_id).to.equal(501);
         });

         it('equal totals skip when a shared (NULL) job is used with no business selected', async () => {
            const db = jobWith(null);
            const before = snapshotStore(db);
            await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
            expect(db._store).to.deep.equal(before);
         });

         it('compares the CURRENT version\'s raw business, not the root\'s', async () => {
            const version = { ...baseJob(), customer_job_id: 502, parent_job_id: 501, current_job_total: '100.00', billing_entity_id: 7, created_at: new Date('2026-05-01T00:00:00Z') };
            const db = buildFakeDb({ customer_jobs: [{ ...baseJob(), billing_entity_id: null }, version], customer_transactions: twoLines() });
            db.setConfig('app.billing_entity_id', 7);
            await shared.updateRecentJobTotal(db, 501, 1, 0, SKIP);
            expect(db._store.customer_jobs).to.have.lengthOf(2);
         });

         // Under a business scope getLatestJobVersion sees only that business's
         // rows plus shared ones. A newer version stamped by ANOTHER business is
         // what the all-business register shows (job-service.js getJobsPage), so
         // the skip must also require the scoped current row to be the newest
         // row of the whole family.
         describe('shared family with interleaved business versions', () => {
            const jobService = require('../../../src/endpoints/job/job-service');
            const at = day => new Date(`2020-01-${day}T00:00:00Z`);
            const interleaved = () => buildFakeDb({
               customer_jobs: [
                  { ...baseJob(), billing_entity_id: null, created_at: at('01') },
                  { ...baseJob(), customer_job_id: 502, parent_job_id: 501, current_job_total: '100.00', billing_entity_id: 7, created_at: at('02') },
                  { ...baseJob(), customer_job_id: 503, parent_job_id: 501, current_job_total: '40.00', billing_entity_id: 8, created_at: at('03') }
               ],
               customer_transactions: [
                  { transaction_id: 1, account_id: 1, customer_job_id: 502, total_transaction: 100, billing_entity_id: 7 },
                  { transaction_id: 2, account_id: 1, customer_job_id: 503, total_transaction: 40, billing_entity_id: 8 }
               ]
            });
            const allBusinessCurrent = db => {
               db.setBillingScope(null);
               return jobService.getLatestJobVersion(db, 501, 1);
            };

            it('a $0 entry in business A, whose version is older than B\'s, still inserts one A version, so the all-business register shows A\'s $100 as before', async () => {
               const db = interleaved();
               expect(Number((await allBusinessCurrent(db)).current_job_total), 'precondition: B\'s $40 version is newest overall').to.equal(40);
               db.setBillingScope(7);
               const result = await shared.updateRecentJobTotal(db, 502, 1, 0, SKIP);
               expect(db._store.customer_jobs).to.have.lengthOf(4);
               expect(result).to.include({ customer_job_id: 504, parent_job_id: 501, current_job_total: 100, billing_entity_id: 7 });
               const current = await allBusinessCurrent(db);
               expect(current.customer_job_id, 'all-business current row').to.equal(504);
               expect(Number(current.current_job_total)).to.equal(100);
            });

            it('a $0 entry in business B, whose version is already newest overall, inserts nothing', async () => {
               const db = interleaved();
               db.setBillingScope(8);
               const before = snapshotStore(db);
               const result = await shared.updateRecentJobTotal(db, 503, 1, 0, SKIP);
               expect(db._store, 'no job row written').to.deep.equal(before);
               expect(result.customer_job_id).to.equal(503);
               expect(Number((await allBusinessCurrent(db)).current_job_total)).to.equal(40);
            });
         });
      });
   });
});

describe('sharedTransactionFunctions retainer-payment linkage', () => {
   const retainerRoot = () => ({ retainer_id: 10, account_id: 1, customer_id: 100, parent_retainer_id: null, current_amount: -500, is_retainer_active: true });
   const retainerSnapshot = () => ({ retainer_id: 11, account_id: 1, customer_id: 100, parent_retainer_id: 10, current_amount: -400, is_retainer_active: true });
   // The transaction stores the snapshot's id (11) post draw-down; the
   // auto-created payment kept the id the user originally selected (10) -
   // both belong to the same chain (root 10).
   const txn = () => ({ account_id: 1, customer_id: 100, retainer_id: 11, transaction_date: '2026-04-01', total_transaction: 100 });
   const linkedPayment = overrides => ({
      payment_id: 900,
      account_id: 1,
      customer_id: 100,
      retainer_id: 10,
      form_of_payment: 'Retainer',
      payment_amount: -100,
      payment_date: '2026-04-01',
      customer_invoice_id: null,
      ...overrides
   });

   it('matches the payment across differing retainer_id values in the same chain', async () => {
      const db = buildFakeDb({ customer_retainers_and_prepayments: [retainerRoot(), retainerSnapshot()], customer_payments: [linkedPayment()] });
      const matches = await shared.findLinkedRetainerPayments(db, txn());
      expect(matches).to.have.lengthOf(1);
      expect(matches[0].payment_id).to.equal(900);
   });

   it('excludes payments that differ on customer, amount, date, or form_of_payment', async () => {
      const db = buildFakeDb({
         customer_retainers_and_prepayments: [retainerRoot(), retainerSnapshot()],
         customer_payments: [
            linkedPayment({ payment_id: 901, customer_id: 999 }),
            linkedPayment({ payment_id: 902, payment_amount: -999 }),
            linkedPayment({ payment_id: 903, payment_date: '2020-01-01' }),
            linkedPayment({ payment_id: 904, form_of_payment: 'Check' })
         ]
      });
      const matches = await shared.findLinkedRetainerPayments(db, txn());
      expect(matches).to.have.lengthOf(0);
   });

   it('returns a warning (no throw) when no candidate payment is found', async () => {
      const db = buildFakeDb({ customer_retainers_and_prepayments: [retainerRoot(), retainerSnapshot()], customer_payments: [] });
      const result = await shared.resolveLinkedRetainerPayment(db, txn(), {});
      expect(result.payment).to.equal(null);
      expect(result.warning).to.match(/no matching retainer payment/);
   });

   it('resolves cleanly to the single unbilled match', async () => {
      const db = buildFakeDb({ customer_retainers_and_prepayments: [retainerRoot(), retainerSnapshot()], customer_payments: [linkedPayment()] });
      const result = await shared.resolveLinkedRetainerPayment(db, txn(), {});
      expect(result.payment.payment_id).to.equal(900);
      expect(result.warning).to.equal(null);
   });

   it('refuses with the given message when the single match is already billed', async () => {
      const db = buildFakeDb({
         customer_retainers_and_prepayments: [retainerRoot(), retainerSnapshot()],
         customer_payments: [linkedPayment({ customer_invoice_id: 5000 })]
      });
      let caught = null;
      try {
         await shared.resolveLinkedRetainerPayment(db, txn(), { refuseIfBilledMessage: 'already billed, contact support' });
      } catch (e) {
         caught = e;
      }
      expect(caught).to.be.an('error');
      expect(caught.message).to.equal('already billed, contact support');
   });

   it('refuses when more than one candidate payment matches, regardless of billed status', async () => {
      const db = buildFakeDb({
         customer_retainers_and_prepayments: [retainerRoot(), retainerSnapshot()],
         customer_payments: [linkedPayment(), linkedPayment({ payment_id: 905 })]
      });
      let caught = null;
      try {
         await shared.resolveLinkedRetainerPayment(db, txn(), {});
      } catch (e) {
         caught = e;
      }
      expect(caught).to.be.an('error');
      expect(caught.message).to.match(/Multiple candidate retainer payments/);
   });

   it('is a no-op for a transaction with no retainer_id', async () => {
      const db = buildFakeDb({ customer_payments: [] });
      const result = await shared.resolveLinkedRetainerPayment(db, { ...txn(), retainer_id: null }, {});
      expect(result.payment).to.equal(null);
      expect(result.warning).to.equal(null);
   });

   it('prefers the exact [retainer_draw:<id>] marker over amount/date matching', async () => {
      const db = buildFakeDb({
         customer_retainers_and_prepayments: [retainerRoot(), retainerSnapshot()],
         customer_payments: [
            // Legacy look-alike (same chain / amount / date) and the exactly linked one.
            linkedPayment({ payment_id: 906 }),
            linkedPayment({ payment_id: 907, payment_date: '2026-05-09', note: shared.retainerDrawMarker(11) })
         ]
      });
      const result = await shared.resolveAutoRetainerPayment(db, txn());
      expect(result.exact).to.equal(true);
      expect(result.payment.payment_id).to.equal(907);
   });

   it('never treats a payment carrying ANOTHER draw marker as a legacy match', async () => {
      const db = buildFakeDb({
         customer_retainers_and_prepayments: [retainerRoot(), retainerSnapshot()],
         customer_payments: [linkedPayment({ note: shared.retainerDrawMarker(12) })]
      });
      const result = await shared.resolveAutoRetainerPayment(db, txn());
      expect(result.payment).to.equal(null);
      expect(result.warning).to.match(/no matching retainer payment/);
   });

   it('parses and builds the draw marker symmetrically', () => {
      expect(shared.retainerDrawMarker(42)).to.equal('[retainer_draw:42]');
      expect(shared.parseRetainerDrawId('hand note [retainer_draw:42]')).to.equal(42);
      expect(shared.parseRetainerDrawId('no marker')).to.equal(null);
      expect(shared.parseRetainerDrawId(null)).to.equal(null);
   });
});

describe('sharedTransactionFunctions.decideFundingAction', () => {
   const decide = args => shared.decideFundingAction({ isFunded: false, isBillable: true, requestedRetainerId: 10, amount: 100, ...args });

   it('funds an unfunded billable entry that selects a retainer', () => {
      expect(decide({})).to.equal('fund');
   });

   it('never funds a non-billable, $0 or retainer-less entry', () => {
      expect(decide({ isBillable: false })).to.equal('none');
      expect(decide({ amount: 0 })).to.equal('none');
      expect(decide({ requestedRetainerId: null })).to.equal('none');
   });

   it('unfunds a funded entry that becomes non-billable or $0, whatever retainer the form still shows', () => {
      expect(decide({ isFunded: true, isBillable: false })).to.equal('unfund');
      expect(decide({ isFunded: true, amount: 0 })).to.equal('unfund');
      expect(decide({ isFunded: true, isBillable: false, requestedRetainerId: null })).to.equal('unfund');
   });

   it('keeps a funded billable entry funded while a retainer is selected', () => {
      expect(decide({ isFunded: true })).to.equal('retain');
   });

   it('refuses silently dropping the retainer from a funded billable entry', () => {
      expect(() => decide({ isFunded: true, requestedRetainerId: null })).to.throw(/Removing the retainer/);
   });
});

describe('sharedTransactionFunctions.addNewTransaction', () => {
   const rootRetainer = overrides => ({
      retainer_id: 10,
      account_id: 1,
      customer_id: 100,
      parent_retainer_id: null,
      display_name: 'Retainer',
      type_of_hold: 'Retainer',
      starting_amount: -500,
      current_amount: -500,
      is_retainer_active: true,
      created_by_user_id: 21,
      ...overrides
   });
   const fixture = (extra = {}) =>
      buildFakeDb({
         users: [{ user_id: 21, account_id: 1 }],
         customer_general_work_descriptions: [{ general_work_description_id: 7, account_id: 1 }],
         customers: baseCustomers(),
         customer_jobs: [baseJob(), otherCustomerJob()],
         customer_transactions: [],
         customer_retainers_and_prepayments: [rootRetainer()],
         customer_payments: [],
         ...extra
      });

   it('uses the selected business on create and the stored business on repricing', async () => {
      const scope = require('../../../src/endpoints/billingEntities/entity-context');
      const db = fixture({ billing_entities: [
         { account_id: 1, billing_entity_id: 10, is_default: true, billing_increment_minutes: 6 },
         { account_id: 1, billing_entity_id: 11, billing_increment_minutes: 5 }
      ] });
      const input = baseTransactionPayload({ entityId: 11, transactionType: 'Time', minutes: 7,
         quantity: 0.1667, unitCost: 137.50, totalTransaction: 22.92, isTransactionBillable: false });
      const created = await scope.run(11, () => shared.addNewTransaction(db, input));
      expect(created).to.include({ billing_entity_id: 11, quantity: 0.1667, total_transaction: 22.92 });

      // Simulate the actual minutes captured by the SQL trigger.
      db._store.customer_transactions[0].actual_duration_minutes = 7;
      db._store.billing_entities[1].billing_increment_minutes = 15;
      const form = { ...input, transactionID: created.transaction_id, note: 'Reviewed' };
      delete form.entityId;
      const saved = await shared.updateTransactionCore(db, { accountId: 1, transaction: form });
      expect(saved.transaction).to.include({ quantity: 0.1667, total_transaction: 22.92 });
      const repriced = await shared.updateTransactionCore(db, { accountId: 1, transaction: {
         ...form, minutes: 8, quantity: 0.25, totalTransaction: 34.38
      } });
      expect(repriced.transaction).to.include({ quantity: 0.25, total_transaction: 34.38 });
   });

   it('refuses (before any writes) when the selected job belongs to a different customer', async () => {
      const db = fixture();
      const before = snapshotStore(db);
      let caught = null;
      try {
         await shared.addNewTransaction(db, baseTransactionPayload({ customerID: 200 })); // job 501 belongs to customer 100
      } catch (e) {
         caught = e;
      }
      expect(caught).to.be.an('error');
      expect(caught.message).to.match(/does not belong to this client/);
      expect(db._store).to.deep.equal(before);
   });

   it('refuses a customer of another account (tenancy) before any writes', async () => {
      const db = fixture({ customers: [{ customer_id: 100, account_id: 2 }] });
      const before = snapshotStore(db);
      const err = await rejection(shared.addNewTransaction(db, baseTransactionPayload()));
      expect(err && err.message).to.match(/Client not found for this account/);
      expect(db._store).to.deep.equal(before);
   });

   it('does not draw down a retainer or create a Retainer payment for a NON-billable transaction', async () => {
      const db = fixture();

      const created = await shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID: 10, isTransactionBillable: false }));

      expect(created.retainer_id).to.equal(null);
      expect(db._store.customer_payments).to.have.lengthOf(0);
      expect(db._store.customer_retainers_and_prepayments).to.have.lengthOf(1); // untouched
   });

   it('does not fund a $0 entry', async () => {
      const db = fixture();
      const created = await shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID: 10, unitCost: 0, totalTransaction: 0 }));
      expect(created.retainer_id).to.equal(null);
      expect(db._store.customer_payments).to.have.lengthOf(0);
      expect(db._store.customer_retainers_and_prepayments).to.have.lengthOf(1);
   });

   it('draws down the retainer and links transaction → draw ← payment exactly', async () => {
      const db = fixture();

      const created = await shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID: 10, isTransactionBillable: true }));

      const retainers = db._store.customer_retainers_and_prepayments;
      expect(retainers).to.have.lengthOf(2); // original + new draw-down snapshot
      const draw = retainers[1];
      expect(draw.parent_retainer_id).to.equal(10);
      expect(draw.current_amount).to.equal(-400);
      expect(draw.is_retainer_active).to.equal(true);
      expect(created.retainer_id).to.equal(draw.retainer_id); // tied to the new draw-down ledger row

      expect(db._store.customer_payments).to.have.lengthOf(1);
      const [payment] = db._store.customer_payments;
      expect(payment.form_of_payment).to.equal('Retainer');
      expect(payment.payment_amount).to.equal(-100);
      expect(payment.payment_date).to.equal('2026-04-01');
      expect(payment.customer_id).to.equal(100);
      expect(payment.customer_invoice_id).to.equal(null);
      expect(payment.retainer_id).to.equal(10); // the chain root
      expect(payment.note).to.equal(`[retainer_draw:${draw.retainer_id}]`);
      expect(payment.created_at).to.deep.include({ __raw: 'clock_timestamp()' });
   });

   // A3 (2026-09 review): the auto payment used to stamp created_by_user_id
   // from transaction.logged_for_user_id (the employee the work is logged
   // FOR), not whoever actually recorded the entry — "admin logs time for
   // Eliza" attributed the payment event to Eliza. The draw snapshot's
   // creator likewise must be the actor, not copied forward from the
   // retainer chain's own creator.
   it('A3: the transaction, its retainer draw and its auto payment are all attributed to loggedByUserID (the actor), not loggedForUserID (the employee)', async () => {
      const db = fixture();
      const created = await shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID: 10, loggedByUserID: 90013, loggedForUserID: 21 }));

      expect(created.created_by_user_id).to.equal(90013);
      expect(created.logged_for_user_id, 'logged_for_user_id itself still records whose work this is').to.equal(21);
      const draw = db._store.customer_retainers_and_prepayments[1];
      expect(draw.created_by_user_id).to.equal(90013);
      const [payment] = db._store.customer_payments;
      expect(payment.created_by_user_id).to.equal(90013);
   });

   it('draws from the chain LATEST balance when the picker hands an older snapshot id', async () => {
      const db = fixture({
         customer_retainers_and_prepayments: [rootRetainer(), rootRetainer({ retainer_id: 11, parent_retainer_id: 10, current_amount: -150 })]
      });
      await shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID: 10 }));
      expect(db._store.customer_retainers_and_prepayments[2].current_amount).to.equal(-50);
   });

   it("refuses another customer's retainer before any write (cross-customer draw)", async () => {
      const db = fixture({
         customer_retainers_and_prepayments: [
            rootRetainer(),
            rootRetainer({ retainer_id: 20, customer_id: 200 }),
            rootRetainer({ retainer_id: 21, customer_id: 200, parent_retainer_id: 20, current_amount: -450 })
         ]
      });
      const before = snapshotStore(db);

      for (const selectedRetainerID of [20, 21]) {
         const err = await rejection(shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID })));
         expect(err && err.message).to.match(/belongs to a different client/);
      }
      expect(db._store).to.deep.equal(before);
   });

   it("refuses a draw larger than the retainer's latest balance, with no writes", async () => {
      const db = fixture({ customer_retainers_and_prepayments: [rootRetainer(), rootRetainer({ retainer_id: 11, parent_retainer_id: 10, current_amount: -60 })] });
      const before = snapshotStore(db);
      const err = await rejection(shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID: 10 })));
      expect(err && err.message).to.match(/not have enough balance.*Available: \$60\.00/);
      expect(db._store).to.deep.equal(before);
   });

   it('never trusts a client-sent invoice link on a new entry', async () => {
      const db = fixture();
      const created = await shared.addNewTransaction(db, baseTransactionPayload({ customerInvoicesID: 5000 }));
      expect(created.customer_invoice_id).to.equal(null);
   });

   it('rolls back the draw, payment and job total when the transaction insert fails', async () => {
      const db = fixture();
      const before = snapshotStore(db);
      const original = transactionsService.createTransaction;
      transactionsService.createTransaction = async () => {
         throw new Error('insert failed');
      };
      try {
         const err = await rejection(shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID: 10 })));
         expect(err && err.message).to.equal('insert failed');
      } finally {
         transactionsService.createTransaction = original;
      }
      expect(db._store).to.deep.equal(before);
   });

   it("joins a caller's transaction: the caller's later failure rolls the entry back too", async () => {
      const db = fixture();
      const before = snapshotStore(db);
      const err = await rejection(
         db.transaction(async trx => {
            await shared.addNewTransaction(trx, baseTransactionPayload({ selectedRetainerID: 10 }));
            throw new Error('caller failed after the insert');
         })
      );
      expect(err && err.message).to.equal('caller failed after the insert');
      expect(db._store).to.deep.equal(before);
   });

   it('a failing AI training insert neither fails nor rolls back the entry', async () => {
      const db = fixture();
      const original = aiCategoryTrainingService.insert;
      aiCategoryTrainingService.insert = async () => {
         throw new Error('training table missing');
      };
      let created;
      try {
         created = await shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID: 10 }));
      } finally {
         aiCategoryTrainingService.insert = original;
      }
      expect(created.transaction_id).to.be.a('number');
      expect(db._store.customer_transactions).to.have.lengthOf(1);
      expect(db._store.customer_payments).to.have.lengthOf(1);
   });

   describe('job version rows (A3, prod data check 2026-11-28)', () => {
      const familyRows = db => db._store.customer_jobs.filter(j => j.customer_job_id === 501 || j.parent_job_id === 501);

      it('a $0 entry leaves the job total unchanged and inserts no job row', async () => {
         const db = fixture();
         const before = structuredClone(db._store.customer_jobs);
         const created = await shared.addNewTransaction(db, baseTransactionPayload({ unitCost: 0, totalTransaction: 0 }));
         expect(created.transaction_id).to.be.a('number');
         expect(db._store.customer_jobs, 'no job row inserted').to.deep.equal(before);
      });

      it('a non-billable $0 entry inserts no job row', async () => {
         const db = fixture();
         const before = structuredClone(db._store.customer_jobs);
         await shared.addNewTransaction(db, baseTransactionPayload({ unitCost: 0, totalTransaction: 0, isTransactionBillable: false }));
         expect(db._store.customer_jobs).to.deep.equal(before);
         expect(db._store.customer_transactions).to.have.lengthOf(1);
      });

      it('a $0 entry on a shared (NULL-business) job under business 7 still inserts exactly one version, stamped 7, as before', async () => {
         const db = fixture({ customer_jobs: [{ ...baseJob(), billing_entity_id: null }, otherCustomerJob()] });
         db.setConfig('app.billing_entity_id', 7);
         await shared.addNewTransaction(db, baseTransactionPayload({ unitCost: 0, totalTransaction: 0 }));
         const rows = familyRows(db);
         expect(rows).to.have.lengthOf(2);
         expect(rows[1]).to.include({ parent_job_id: 501, current_job_total: 0, billing_entity_id: 7 });
      });

      it('a $0 entry on a business-7 job under business 7 inserts no job row', async () => {
         const db = fixture({ customer_jobs: [{ ...baseJob(), billing_entity_id: 7 }, otherCustomerJob()] });
         db.setConfig('app.billing_entity_id', 7);
         const before = structuredClone(db._store.customer_jobs);
         await shared.addNewTransaction(db, baseTransactionPayload({ unitCost: 0, totalTransaction: 0 }));
         expect(db._store.customer_jobs).to.deep.equal(before);
      });

      it('an entry that changes the total inserts exactly one version row, as before', async () => {
         const db = fixture({ customer_retainers_and_prepayments: [] });
         await shared.addNewTransaction(db, baseTransactionPayload({ totalTransaction: 100 }));
         const rows = familyRows(db);
         expect(rows).to.have.lengthOf(2);
         const { customer_job_id, created_at, ...copied } = rows[1];
         const { customer_job_id: _rootId, ...root } = baseJob();
         expect(copied).to.deep.equal({ ...root, parent_job_id: 501, current_job_total: 100 });
         expect(created_at).to.be.an.instanceOf(Date);
      });

      it('a non-billable entry with an amount still changes the total, so it still inserts one row (job totals include non-billable work)', async () => {
         const db = fixture();
         await shared.addNewTransaction(db, baseTransactionPayload({ totalTransaction: 100, isTransactionBillable: false }));
         expect(familyRows(db)).to.have.lengthOf(2);
         expect(familyRows(db)[1].current_job_total).to.equal(100);
      });
   });
});

describe('sharedTransactionFunctions.updateTransactionCore / deleteTransactionCore', () => {
   const root = (id, customerId, amount) => ({
      retainer_id: id,
      account_id: 1,
      customer_id: customerId,
      parent_retainer_id: null,
      display_name: `Retainer ${id}`,
      type_of_hold: 'Retainer',
      starting_amount: -amount,
      current_amount: -amount,
      is_retainer_active: true,
      created_by_user_id: 21
   });
   const fixture = (retainers = [root(10, 100, 500)]) =>
      buildFakeDb({
         users: [{ user_id: 21, account_id: 1 }],
         customer_general_work_descriptions: [{ general_work_description_id: 7, account_id: 1 }],
         customers: baseCustomers(),
         customer_jobs: [baseJob(), { ...baseJob(), customer_job_id: 502 }, otherCustomerJob()],
         customer_transactions: [],
         customer_retainers_and_prepayments: retainers,
         customer_payments: []
      });
   const create = (db, overrides) => shared.addNewTransaction(db, baseTransactionPayload({ selectedRetainerID: 10, ...overrides }));
   // What EditTransaction / DeleteTimeOrCharge send back: the stored row as a form.
   const formFor = (row, overrides) => ({
      transactionID: row.transaction_id,
      customerID: row.customer_id,
      customerJobID: row.customer_job_id,
      selectedRetainerID: row.retainer_id,
      loggedForUserID: 21,
      selectedGeneralWorkDescriptionID: 7,
      detailedJobDescription: 'work',
      transactionDate: row.transaction_date,
      transactionType: 'Charge',
      quantity: 1,
      unitCost: row.total_transaction,
      totalTransaction: row.total_transaction,
      isTransactionBillable: row.is_transaction_billable,
      isInAdditionToMonthlyCharge: false,
      loggedByUserID: 21,
      note: '',
      ...overrides
   });
   const update = (db, row, overrides) => shared.updateTransactionCore(db, { accountId: 1, transaction: formFor(row, overrides) });
   const remove = (db, row) => shared.deleteTransactionCore(db, { accountId: 1, transaction: formFor(row) });
   const retainerRow = (db, id) => db._store.customer_retainers_and_prepayments.find(r => r.retainer_id === id);
   const txnRow = (db, id) => db._store.customer_transactions.find(t => t.transaction_id === id);
   const paymentFor = (db, drawId) => db._store.customer_payments.find(p => p.note === shared.retainerDrawMarker(drawId));

   it('applies the locked transaction’s business rules when an edit omits the business', async () => {
      const db = fixture();
      const row = await create(db, { selectedRetainerID: null });
      txnRow(db, row.transaction_id).billing_entity_id = 2;
      db._store.billing_entities = [
         { account_id: 1, billing_entity_id: 1, is_default: true, bill_unlisted_work: true },
         { account_id: 1, billing_entity_id: 2, is_default: false, bill_unlisted_work: false }
      ];
      const result = await update(db, row);
      expect(result.transaction.is_transaction_billable).to.equal(false);
      expect(result.billableBlockedBy[0].kind).to.equal('unlisted_work');
   });

   it('billable → non-billable gives back exactly its own draw and deletes its own payment; later draws keep their size', async () => {
      const db = fixture();
      const first = await create(db, { totalTransaction: 100 });
      const second = await create(db, { totalTransaction: 50, unitCost: 50 });
      expect(retainerRow(db, second.retainer_id).current_amount).to.equal(-350);

      const result = await update(db, first, { isTransactionBillable: false });
      expect(result.action).to.equal('unfund');

      expect(retainerRow(db, first.retainer_id), 'its draw row is gone').to.equal(undefined);
      expect(retainerRow(db, second.retainer_id).current_amount, 'the later draw still draws $50 from $500').to.equal(-450);
      expect(retainerRow(db, 10).current_amount).to.equal(-500);
      expect(paymentFor(db, first.retainer_id)).to.equal(undefined);
      expect(paymentFor(db, second.retainer_id).payment_amount).to.equal(-50);

      const stored = txnRow(db, first.transaction_id);
      expect(stored.is_transaction_billable).to.equal(false);
      expect(stored.retainer_id).to.equal(null);
   });

   it('refuses making an entry non-billable once its payment is billed — nothing changes', async () => {
      const db = fixture();
      const funded = await create(db);
      paymentFor(db, funded.retainer_id).customer_invoice_id = 7000;
      const before = snapshotStore(db);

      const err = await rejection(update(db, funded, { isTransactionBillable: false }));
      expect(err && err.message).to.match(/already been billed/);
      expect(db._store).to.deep.equal(before);
   });

   it('non-billable → billable with a retainer creates the draw and its linked payment', async () => {
      const db = fixture();
      const entry = await create(db, { isTransactionBillable: false });
      expect(entry.retainer_id).to.equal(null);

      const result = await update(db, entry, { isTransactionBillable: true, selectedRetainerID: 10 });
      expect(result.action).to.equal('fund');

      const stored = txnRow(db, entry.transaction_id);
      const draw = retainerRow(db, stored.retainer_id);
      expect(draw.parent_retainer_id).to.equal(10);
      expect(draw.current_amount).to.equal(-400);
      const payment = paymentFor(db, draw.retainer_id);
      expect(payment.payment_amount).to.equal(-100);
      expect(payment.retainer_id).to.equal(10);
   });

   // A3 (2026-09 review): writeRetainerDraw copied the retainer chain's own
   // creator forward, and the auto payment stamped transaction.logged_for_user_id
   // (the entry's logged-for employee) — neither is who actually performed
   // THIS edit. Both must record the actorId the router passes (req.user.user_id).
   it('A3: a "fund" edit attributes the new draw and its auto payment to the actor performing the edit, and preserves the entry\'s original creator', async () => {
      const db = fixture();
      const entry = await create(db, { isTransactionBillable: false, loggedByUserID: 21 }); // created by user 21, unfunded
      expect(txnRow(db, entry.transaction_id).created_by_user_id).to.equal(21);

      const result = await shared.updateTransactionCore(db, {
         accountId: 1,
         actorId: 90013, // a DIFFERENT user is the one performing THIS edit
         transaction: formFor(entry, { isTransactionBillable: true, selectedRetainerID: 10 })
      });
      expect(result.action).to.equal('fund');

      const stored = txnRow(db, entry.transaction_id);
      expect(stored.created_by_user_id, "the entry's own original creator survives the edit").to.equal(21);
      const draw = retainerRow(db, stored.retainer_id);
      expect(draw.created_by_user_id, 'the NEW draw records the actor making THIS edit').to.equal(90013);
      const payment = paymentFor(db, draw.retainer_id);
      expect(payment.created_by_user_id, "the auto payment's creator is the acting editor, not the entry's original creator").to.equal(90013);
   });

   it('A3: without an explicit actorId, a "fund" edit falls back to the stored transaction\'s own creator (internal callers with no request identity)', async () => {
      const db = fixture();
      const entry = await create(db, { isTransactionBillable: false, loggedByUserID: 77 });
      const result = await shared.updateTransactionCore(db, { accountId: 1, transaction: formFor(entry, { isTransactionBillable: true, selectedRetainerID: 10 }) });
      expect(result.action).to.equal('fund');
      const draw = retainerRow(db, txnRow(db, entry.transaction_id).retainer_id);
      expect(draw.created_by_user_id).to.equal(77);
   });

   it('a date-only edit moves the linked payment date (no retainer movement)', async () => {
      const db = fixture();
      const funded = await create(db);
      const retainersBefore = structuredClone(db._store.customer_retainers_and_prepayments);

      await update(db, funded, { transactionDate: '2026-04-15' });

      expect(paymentFor(db, funded.retainer_id).payment_date).to.equal('2026-04-15');
      expect(paymentFor(db, funded.retainer_id).payment_amount).to.equal(-100);
      expect(db._store.customer_retainers_and_prepayments).to.deep.equal(retainersBefore);
   });

   it('an amount edit re-prices its draw in place (later draws keep their size) and the payment', async () => {
      const db = fixture();
      const first = await create(db, { totalTransaction: 100 });
      const second = await create(db, { totalTransaction: 50, unitCost: 50 });

      await update(db, first, { totalTransaction: 150, unitCost: 150 });

      expect(retainerRow(db, first.retainer_id).current_amount).to.equal(-350);
      expect(retainerRow(db, second.retainer_id).current_amount).to.equal(-300);
      expect(paymentFor(db, first.retainer_id).payment_amount).to.equal(-150);
      expect(paymentFor(db, second.retainer_id).payment_amount).to.equal(-50);
      expect(txnRow(db, first.transaction_id).retainer_id, 'the link does not move').to.equal(first.retainer_id);
   });

   it('refuses an increase the retainer cannot cover — nothing changes', async () => {
      const db = fixture([root(10, 100, 120)]);
      const funded = await create(db);
      const before = snapshotStore(db);
      const err = await rejection(update(db, funded, { totalTransaction: 150, unitCost: 150 }));
      expect(err && err.message).to.match(/greater than the current retainer balance.*at most \$20\.00/);
      expect(db._store).to.deep.equal(before);
   });

   it("a job move shifts the totals between jobs and the payment's job", async () => {
      const db = fixture();
      const funded = await create(db);
      await update(db, funded, { customerJobID: 502 });
      expect(paymentFor(db, funded.retainer_id).customer_job_id).to.equal(502);
      const versions = db._store.customer_jobs.filter(j => j.parent_job_id === 502);
      expect(versions.pop().current_job_total).to.equal(100);
   });

   it("refuses switching a funded entry to a different retainer chain, or dropping its retainer", async () => {
      const db = fixture([root(10, 100, 500), root(30, 100, 500)]);
      const funded = await create(db);
      const before = snapshotStore(db);
      expect((await rejection(update(db, funded, { selectedRetainerID: 30 }))).message).to.match(/Retainer\/ Prepayment change not allowed/);
      expect((await rejection(update(db, funded, { selectedRetainerID: null }))).message).to.match(/Removing the retainer/);
      expect(db._store).to.deep.equal(before);
      // Re-selecting the same retainer through a different row of its chain is not a change.
      await update(db, funded, { selectedRetainerID: 10, detailedJobDescription: 'reworded' });
   });

   it("refuses funding an update from another customer's retainer", async () => {
      const db = fixture([root(10, 100, 500), root(20, 200, 500)]);
      const entry = await create(db, { isTransactionBillable: false });
      const before = snapshotStore(db);
      const err = await rejection(update(db, entry, { isTransactionBillable: true, selectedRetainerID: 20 }));
      expect(err && err.message).to.match(/belongs to a different client/);
      expect(db._store).to.deep.equal(before);
   });

   it("refuses updating or deleting an entry whose stored draw sits on another customer's retainer", async () => {
      // The pre-fix create path wrote exactly this: customer 100's entry drawing on customer 200's chain.
      const db = fixture([root(10, 100, 500), root(20, 200, 500), { ...root(21, 200, 500), parent_retainer_id: 20, current_amount: -400 }]);
      db._store.customer_transactions.push({
         transaction_id: 77,
         logged_for_user_id: 21,
         account_id: 1,
         customer_id: 100,
         customer_job_id: 501,
         retainer_id: 21,
         customer_invoice_id: null,
         transaction_date: '2026-04-01',
         total_transaction: 100,
         is_transaction_billable: true
      });
      db._store.customer_payments.push({ payment_id: 1, account_id: 1, customer_id: 100, retainer_id: 20, payment_amount: -100, payment_date: '2026-04-01', form_of_payment: 'Retainer', customer_invoice_id: null, note: null });
      const stored = txnRow(db, 77);
      const before = snapshotStore(db);

      expect((await rejection(update(db, stored, { totalTransaction: 90, unitCost: 90 }))).message).to.match(/belongs to a different client/);
      expect((await rejection(update(db, stored, { isTransactionBillable: false }))).message).to.match(/belongs to a different client/);
      expect((await rejection(remove(db, stored))).message).to.match(/belongs to a different client/);
      expect(db._store).to.deep.equal(before);
   });

   it("refuses (via the payments module's resolver) when the marker names a row that is not a draw", async () => {
      // An entry pointing at the retainer ROOT, with a payment marker naming it:
      // resolveRetainerDrawForPayment refuses rather than move the retainer itself.
      const db = fixture();
      db._store.customer_transactions.push({
         transaction_id: 66,
         logged_for_user_id: 21,
         account_id: 1,
         customer_id: 100,
         customer_job_id: 501,
         retainer_id: 10,
         customer_invoice_id: null,
         transaction_date: '2026-04-01',
         total_transaction: 100,
         is_transaction_billable: true
      });
      db._store.customer_payments.push({ payment_id: 1, account_id: 1, customer_id: 100, retainer_id: 10, payment_amount: -100, payment_date: '2026-04-01', form_of_payment: 'Retainer', customer_invoice_id: null, note: '[retainer_draw:10]' });
      const before = snapshotStore(db);

      const err = await rejection(update(db, txnRow(db, 66), { totalTransaction: 90, unitCost: 90 }));
      expect(err && err.code).to.equal('RETAINER_DRAW_MISMATCH');
      expect((await rejection(remove(db, txnRow(db, 66)))).code).to.equal('RETAINER_DRAW_MISMATCH');
      expect(db._store).to.deep.equal(before);
   });

   it('keeps the stored-row guards: not found, billed, and customer moves', async () => {
      const db = fixture();
      const entry = await create(db);
      expect((await rejection(update(db, { ...entry, transaction_id: 999 }))).message).to.match(/Transaction was not found/);
      expect((await rejection(remove(db, { ...entry, transaction_id: 999 }))).message).to.match(/Transaction was not found/);
      expect((await rejection(update(db, entry, { customerID: 200 }))).message).to.match(/different client is not supported/);
      expect((await rejection(update(db, entry, { customerJobID: 601 }))).message).to.match(/does not belong to this client/);
      expect((await rejection(update(db, entry, { transactionType: 'bogus' }))).message).to.match(/Invalid transaction_type/);

      txnRow(db, entry.transaction_id).customer_invoice_id = 7000;
      expect((await rejection(update(db, entry))).message).to.match(/attached to an invoice and cannot be updated/);
      expect((await rejection(remove(db, entry))).message).to.match(/attached to an invoice and cannot be deleted/);
   });

   it('delete removes exactly its own draw and payment when two entries share retainer, date and amount', async () => {
      const db = fixture();
      const first = await create(db);
      const second = await create(db);
      // Amount/date matching alone cannot tell these two apart.
      expect(db._store.customer_payments.map(p => [p.payment_amount, p.payment_date])).to.deep.equal([
         [-100, '2026-04-01'],
         [-100, '2026-04-01']
      ]);

      await remove(db, first);

      expect(txnRow(db, first.transaction_id)).to.equal(undefined);
      expect(retainerRow(db, first.retainer_id)).to.equal(undefined);
      expect(paymentFor(db, first.retainer_id)).to.equal(undefined);
      expect(retainerRow(db, second.retainer_id).current_amount).to.equal(-400);
      expect(paymentFor(db, second.retainer_id).payment_amount).to.equal(-100);
      expect(db._store.customer_payments).to.have.lengthOf(1);

      await remove(db, second);
      expect(db._store.customer_retainers_and_prepayments.map(r => r.retainer_id)).to.deep.equal([10]);
      expect(db._store.customer_payments).to.have.lengthOf(0);
   });

   it('delete of a legacy entry (no marker) deletes its single matching payment and compensates the retainer', async () => {
      const db = fixture([root(10, 100, 500), { ...root(11, 100, 500), parent_retainer_id: 10, current_amount: -400 }]);
      db._store.customer_transactions.push({
         transaction_id: 88,
         account_id: 1,
         customer_id: 100,
         customer_job_id: 501,
         retainer_id: 11,
         customer_invoice_id: null,
         transaction_date: '2026-04-01',
         total_transaction: 100,
         is_transaction_billable: true
      });
      db._store.customer_payments.push({ payment_id: 1, account_id: 1, customer_id: 100, retainer_id: 10, payment_amount: -100, payment_date: '2026-04-01', form_of_payment: 'Retainer', customer_invoice_id: null, note: null });

      await remove(db, txnRow(db, 88));

      expect(db._store.customer_payments).to.have.lengthOf(0);
      const chain = db._store.customer_retainers_and_prepayments;
      expect(chain.map(r => r.current_amount)).to.deep.equal([-500, -400, -500]);
      expect(chain[2].parent_retainer_id).to.equal(10);
   });

   it('refuses deleting an entry whose payment is billed — nothing changes', async () => {
      const db = fixture();
      const funded = await create(db);
      paymentFor(db, funded.retainer_id).customer_invoice_id = 7000;
      const before = snapshotStore(db);
      const err = await rejection(remove(db, funded));
      expect(err && err.message).to.match(/already been billed and cannot be removed/);
      expect(db._store).to.deep.equal(before);
   });

   it('rolls every write back when the final write fails', async () => {
      const db = fixture();
      const funded = await create(db);
      const before = snapshotStore(db);
      const original = transactionsService.deleteTransaction;
      transactionsService.deleteTransaction = async () => {
         throw new Error('delete failed');
      };
      try {
         expect((await rejection(remove(db, funded))).message).to.equal('delete failed');
      } finally {
         transactionsService.deleteTransaction = original;
      }
      expect(db._store).to.deep.equal(before);
   });

   describe('job version rows on edit and delete (A3)', () => {
      // Job 501 stores the true family total: a $100 entry and a $0 entry.
      const line = (id, amount) => ({
         transaction_id: id, account_id: 1, customer_id: 100, customer_job_id: 501, retainer_id: null, customer_invoice_id: null,
         transaction_date: '2026-04-01', total_transaction: amount, is_transaction_billable: true, logged_for_user_id: 21, created_by_user_id: 21
      });
      const seeded = () => {
         const db = fixture();
         db._store.customer_jobs[0].current_job_total = '100.00';
         db._store.customer_transactions.push(line(80, 100), line(81, 0));
         return db;
      };
      const versionsOf = (db, rootId) => db._store.customer_jobs.filter(j => j.parent_job_id === rootId);

      it('an amount edit inserts exactly one version row with the new family total', async () => {
         const db = seeded();
         await update(db, txnRow(db, 80), { totalTransaction: 150, unitCost: 150 });
         expect(versionsOf(db, 501)).to.have.lengthOf(1);
         expect(versionsOf(db, 501)[0].current_job_total).to.equal(150);
      });

      it('edits that do not change the amount insert no job row (unchanged)', async () => {
         const db = seeded();
         const before = structuredClone(db._store.customer_jobs);
         await update(db, txnRow(db, 80), { detailedJobDescription: 'reworded' });
         await update(db, txnRow(db, 80), { isTransactionBillable: false });
         expect(db._store.customer_jobs).to.deep.equal(before);
      });

      it('moving an entry with an amount to another job family still writes one version on each side', async () => {
         const db = seeded();
         await update(db, txnRow(db, 80), { customerJobID: 502 });
         expect(versionsOf(db, 501).map(j => j.current_job_total)).to.deep.equal([0]);
         expect(versionsOf(db, 502).map(j => j.current_job_total)).to.deep.equal([100]);
      });

      it('moving a $0 entry to another job family still writes one version on each side, as before (edits keep their behavior)', async () => {
         const db = seeded();
         await update(db, txnRow(db, 81), { customerJobID: 502 });
         expect(txnRow(db, 81).customer_job_id).to.equal(502);
         expect(versionsOf(db, 501).map(j => j.current_job_total)).to.deep.equal([100]);
         expect(versionsOf(db, 502).map(j => j.current_job_total)).to.deep.equal([0]);
      });

      it('deleting an entry with an amount inserts exactly one version row with the reduced total', async () => {
         const db = seeded();
         await remove(db, txnRow(db, 80));
         expect(txnRow(db, 80)).to.equal(undefined);
         expect(versionsOf(db, 501).map(j => j.current_job_total)).to.deep.equal([0]);
      });

      it('deleting a $0 entry still writes one version row, as before (deletes keep their behavior)', async () => {
         const db = seeded();
         await remove(db, txnRow(db, 81));
         expect(txnRow(db, 81)).to.equal(undefined);
         expect(versionsOf(db, 501).map(j => j.current_job_total)).to.deep.equal([100]);
      });
   });

   describe('tracker-sourced transactions', () => {
      // Production code uses the schema-qualified names, and the fake DB keys
      // tables by exact string — seed and assert under the same keys.
      const ENTRIES = 'public.timesheet_entries';
      const SUGGESTIONS = 'public.ai_time_tracker_transaction_suggestions';
      const trackerFixture = (txnOverrides = {}) => {
         const db = fixture();
         db._store.customer_transactions.push({
            transaction_id: 90,
            account_id: 1,
            customer_id: 100,
            customer_job_id: 501,
            retainer_id: null,
            customer_invoice_id: null,
            transaction_date: '2026-04-01',
            total_transaction: 100,
            is_transaction_billable: true,
            source_timesheet_entry_id: 700,
            ...txnOverrides
         });
         db._store[ENTRIES] = [{ account_id: 1, timesheet_entry_id: 700, is_processed: true, is_deleted: false, hold_reason: null, suggested_customer_id: 100 }];
         db._store[SUGGESTIONS] = [{ account_id: 1, timesheet_entry_id: 700, status: 'applied' }];
         return db;
      };

      const legacyFixture = () => {
         const db = trackerFixture({ source_timesheet_entry_id: null });
         db._store.ai_category_training_examples = [{ account_id: 1, transaction_id: 90, timesheet_entry_id: 700 }];
         return db;
      };

      it('refuses a manual posting of a tracker row with only a legacy link', async () => {
         const db = legacyFixture();
         const err = await rejection(create(db, { timesheetEntryID: 700, selectedRetainerID: null }));
         expect(err).to.include({ statusCode: 409 });
         expect(err.message).to.match(/already been posted/);
         expect(db._store.customer_transactions).to.have.length(1);
      });

      it('reopens a legacy source and its suggestion after the last live posting is deleted', async () => {
         const db = legacyFixture();
         await remove(db, txnRow(db, 90));
         expect(db._store[ENTRIES][0]).to.include({ is_processed: false, hold_reason: 'transaction_deleted' });
         expect(db._store[SUGGESTIONS][0].status).to.equal('pending_review');
      });

      for (const link of ['direct', 'legacy']) {
         it('preserves the tracker row when another live ' + link + ' posting exists', async () => {
            const db = legacyFixture();
            db._store.customer_transactions.push({ ...txnRow(db, 90), transaction_id: 91,
               source_timesheet_entry_id: link === 'direct' ? 700 : null });
            if (link === 'legacy') db._store.ai_category_training_examples.push({ account_id: 1, transaction_id: 91, timesheet_entry_id: 700 });
            await remove(db, txnRow(db, 90));
            expect(db._store[ENTRIES][0].is_processed).to.equal(true);
            expect(db._store[SUGGESTIONS][0].status).to.equal('applied');
         });
      }

      it('deleting an unbilled tracker-sourced transaction returns the row to review and re-opens its suggestion', async () => {
         const db = trackerFixture();
         await remove(db, txnRow(db, 90));

         expect(txnRow(db, 90)).to.equal(undefined);
         const [entry] = db._store[ENTRIES];
         expect(entry.is_processed).to.equal(false);
         expect(entry.hold_reason).to.equal('transaction_deleted');
         expect(entry.suggested_customer_id, 'customer data kept').to.equal(100);
         expect(db._store[SUGGESTIONS][0].status).to.equal('pending_review');
      });

      it('an auto-ingested suggestion (auto_applied) also re-opens for review', async () => {
         const db = trackerFixture();
         db._store[SUGGESTIONS][0].status = 'auto_applied';
         await remove(db, txnRow(db, 90));
         expect(db._store[SUGGESTIONS][0].status).to.equal('pending_review');
      });

      it('a rejected suggestion is not re-opened by the delete', async () => {
         const db = trackerFixture();
         db._store[SUGGESTIONS][0].status = 'rejected';
         await remove(db, txnRow(db, 90));
         expect(db._store[SUGGESTIONS][0].status).to.equal('rejected');
      });

      it('a billed tracker-sourced transaction stays undeletable and its tracker row is untouched', async () => {
         const db = trackerFixture({ customer_invoice_id: 7000 });
         const before = snapshotStore(db);
         const err = await rejection(remove(db, txnRow(db, 90)));
         expect(err && err.message).to.match(/attached to an invoice/);
         expect(db._store).to.deep.equal(before);
      });

      it('deleting a transaction with no tracker source leaves tracker tables alone', async () => {
         const db = trackerFixture({ source_timesheet_entry_id: null });
         const before = { entries: structuredClone(db._store[ENTRIES]), suggestions: structuredClone(db._store[SUGGESTIONS]) };
         await remove(db, txnRow(db, 90));
         expect(db._store[ENTRIES]).to.deep.equal(before.entries);
         expect(db._store[SUGGESTIONS]).to.deep.equal(before.suggestions);
      });
   });
});
