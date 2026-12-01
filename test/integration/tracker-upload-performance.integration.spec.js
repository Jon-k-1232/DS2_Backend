const http = require('http');
const { performance } = require('perf_hooks');
const { expect } = require('chai');
const dayjs = require('dayjs');
const { bootHttp, uniqueName } = require('./_http');
const { buildSheet } = require('../fixtures/buildTrackerFixtures');
const withTrackerRange = require('../fixtures/withTrackerRange');
const { deleteObject } = require('../../src/utils/s3');

const FULL_HEIGHT = 'A1:I1048576';
const ENTRY_COUNT = 40;
const HEALTH_RESET_RETRIES = 5;

// supertest(app) starts a throwaway server on an ephemeral port for every request and closes it when
// the response arrives. Node's global agent keeps the client socket alive (default since Node 19), and
// the OS can hand the same port to the next throwaway server, so a later request can be written to a
// pooled socket whose server is already gone and fail with ECONNRESET. A fresh non-keep-alive agent per
// request never pools a socket, so there is nothing stale to reuse.
const freshAgent = () => new http.Agent({ keepAlive: false });

describe('tracker upload performance and validation', function () {
   this.timeout(180000);
   let h;
   let company;
   const storedKeys = new Set();
   const savedEnv = {};

   before(async function () {
      h = await bootHttp.call(this);
      for (const key of ['TIME_TRACKER_AI_FEATURE_FLAG', 'UPLOAD_DESCRIPTION_CHECK']) {
         savedEnv[key] = process.env[key];
         process.env[key] = 'off';
      }
   });
   beforeEach(() => { company = uniqueName('Tracker Performance'); });

   const entries = () => h.db('timesheet_entries').where({
      account_id: h.accountID, user_id: h.employeeUserID, company_name: company
   });
   const cleanUploads = async () => {
      await entries().del();
      const deletions = await Promise.allSettled(Array.from(storedKeys, async key => {
         await h.db('tracker_file_owners').where({ account_id: h.accountID, s3_key: key }).del();
         await deleteObject(key);
         storedKeys.delete(key);
      }));
      const failed = deletions.find(deletion => deletion.status === 'rejected');
      if (failed) throw failed.reason;
   };
   afterEach(cleanUploads);
   after(async () => {
      for (const [key, value] of Object.entries(savedEnv)) {
         if (value === undefined) delete process.env[key];
         else process.env[key] = value;
      }
      if (h) await h.close();
   });

   const tracker = async (blankDurationRows = []) => {
      const date = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
      const rows = Array.from({ length: ENTRY_COUNT }, (_, i) => ({
         date, customer: { company }, category: 'Monthly Services',
         duration: blankDurationRows.includes(i + 6) ? null : 10,
         notes: `Reconciled ledger item ${i + 1}`
      }));
      return buildSheet({ employee: 'Eliza Smith', startDate: date, endDate: date, rows }).xlsx.writeBuffer();
   };

   const upload = async buffer => {
      const req = h.request.post(`/time-tracking/upload/${h.accountID}/${h.adminUserID}`)
         .query({ ownerUserID: h.employeeUserID })
         .set('Authorization', `Bearer ${h.mint('admin')}`)
         .set('Content-Type', 'application/octet-stream')
         .set('x-file-name', 'tracker.xlsx')
         .agent(freshAgent())
         .send(buffer);
      const start = performance.now();
      const res = await req;
      const elapsed = performance.now() - start;
      if (res.body.storedKey) storedKeys.add(res.body.storedKey);
      return { res, elapsed };
   };

   it('inserts the same rows for a full-height range in under 2000 ms', async () => {
      const plain = await tracker();
      const inflated = await withTrackerRange(plain, FULL_HEIGHT);
      const baseline = await upload(plain);
      expect(baseline.res.status).to.equal(201);
      const count = Number((await entries().count({ n: '*' }).first()).n);
      expect(count).to.equal(ENTRY_COUNT);
      // Remove the baseline so duplicate detection allows the exact same work again.
      await cleanUploads();

      const { res, elapsed } = await upload(inflated);
      expect(res.status).to.equal(201);
      expect(elapsed, 'full upload (ms)').to.be.lessThan(2000);
      expect(Number((await entries().count({ n: '*' }).first()).n)).to.equal(count);
   });

   it('serves /healthz in under 500 ms throughout a full-height upload', async () => {
      const inflated = await withTrackerRange(await tracker(), FULL_HEIGHT);
      let uploading = true;
      // A reset is a transport artifact of the test's own per-request server, not a slow answer, so only
      // ECONNRESET is retried and the timer restarts with each attempt. Every probe that does get a
      // response is still held to the 500 ms bound below; any other error fails the test.
      const getHealth = async () => {
         for (let attempt = 1; ; attempt++) {
            const start = performance.now();
            try {
               const res = await h.request.get('/healthz').agent(freshAgent());
               return { status: res.status, elapsed: performance.now() - start };
            } catch (error) {
               if (error.code !== 'ECONNRESET' || attempt >= HEALTH_RESET_RETRIES) throw error;
            }
         }
      };
      const probeHealth = async () => {
         const probes = [];
         // The first GET can finish during authentication. Keep a GET outstanding
         // through validation so a later synchronous stall also affects a probe.
         do {
            probes.push(await getHealth());
         } while (uploading);
         return probes;
      };
      const [uploadResult, probeResults] = await Promise.allSettled([
         upload(inflated).finally(() => { uploading = false; }), probeHealth()
      ]);
      if (uploadResult.status === 'rejected') throw uploadResult.reason;
      if (probeResults.status === 'rejected') throw probeResults.reason;
      const result = uploadResult.value;
      expect(result.res.status).to.equal(201);
      expect(result.elapsed, 'full upload (ms)').to.be.lessThan(2000);
      for (const probe of probeResults.value) {
         expect(probe.status).to.equal(200);
         expect(probe.elapsed, 'concurrent health check (ms)').to.be.lessThan(500);
      }
   });

   it('names each spreadsheet row with a blank Duration', async () => {
      const badRows = [8, 41];
      const { res } = await upload(await withTrackerRange(await tracker(badRows), FULL_HEIGHT));
      expect(res.status).to.equal(400);
      expect(res.body.errors).to.have.lengthOf(badRows.length);
      for (const row of badRows) {
         expect(res.body.errors.filter(message => new RegExp(`column "Duration" at row ${row}\\b`, 'i').test(message))).to.have.lengthOf(1);
      }
      expect(await entries()).to.be.empty;
   });

   it('identifies an identical upload and leaves its persisted entries unchanged', async () => {
      const buffer = await withTrackerRange(await tracker(), FULL_HEIGHT);
      const first = await upload(buffer);
      expect(first.res.status).to.equal(201);
      const entryIds = () => entries().orderBy('timesheet_entry_id').pluck('timesheet_entry_id');
      const originalIds = await entryIds();
      expect(originalIds).to.have.lengthOf(ENTRY_COUNT);

      const { res } = await upload(buffer);
      expect(res.status).to.equal(409);
      expect(res.body.duplicate_of).to.include({ timesheet_name: first.res.body.fileName });
      expect(await entryIds()).to.deep.equal(originalIds);
   });
});
