const http = require('http');
const { performance } = require('perf_hooks');
const { expect } = require('chai');
const supertest = require('supertest');
const dayjs = require('dayjs');
const { bootHttp, uniqueName } = require('./_http');
const { buildSheet } = require('../fixtures/buildTrackerFixtures');
const withTrackerRange = require('../fixtures/withTrackerRange');
const { deleteObject } = require('../../src/utils/s3');

const FULL_HEIGHT = 'A1:I1048576';
const ENTRY_COUNT = 40;
const MIN_PROBES_DURING_UPLOAD = 3;

// supertest(app) starts a throwaway server per request and closes it when the response arrives, so
// concurrent requests churn servers and sockets (ECONNRESET). This file starts ONE real server and sends
// every request, upload and /healthz probes alike, to it.
describe('tracker upload performance and validation', function () {
   this.timeout(180000);
   let h;
   let server;
   let serverUrl;
   let request;
   let probeAgent;
   let company;
   const sockets = new Set();
   const storedKeys = new Set();
   const savedEnv = {};

   before(async function () {
      h = await bootHttp.call(this);
      for (const key of ['TIME_TRACKER_AI_FEATURE_FLAG', 'UPLOAD_DESCRIPTION_CHECK']) {
         savedEnv[key] = process.env[key];
         process.env[key] = 'off';
      }
      server = h.app.listen(0, '127.0.0.1');
      server.on('connection', socket => {
         sockets.add(socket);
         socket.on('close', () => sockets.delete(socket));
      });
      await new Promise((resolve, reject) => {
         server.once('listening', resolve);
         server.once('error', reject);
      });
      serverUrl = `http://127.0.0.1:${server.address().port}`;
      request = supertest(serverUrl);
      probeAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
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
      try {
         if (probeAgent) probeAgent.destroy();
         if (server && server.listening) {
            const closed = new Promise(resolve => server.close(resolve));
            for (const socket of sockets) socket.destroy();
            await closed;
         }
      } finally {
         if (h) await h.close();
      }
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
      const req = request.post(`/time-tracking/upload/${h.accountID}/${h.adminUserID}`)
         .query({ ownerUserID: h.employeeUserID })
         .set('Authorization', `Bearer ${h.mint('admin')}`)
         .set('Content-Type', 'application/octet-stream')
         .set('x-file-name', 'tracker.xlsx')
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
      // No retry: any error, including a reset, fails the test.
      const getHealth = () => new Promise((resolve, reject) => {
         const start = performance.now();
         const req = http.get(`${serverUrl}/healthz`, { agent: probeAgent }, res => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode, elapsed: performance.now() - start }));
            res.on('error', reject);
         });
         req.on('error', reject);
      });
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
      expect(probeResults.value.length, 'probes completed during upload').to.be.at.least(MIN_PROBES_DURING_UPLOAD);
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
