'use strict';
const { gunzipSync } = require('node:zlib');
const express = require('express');
const knex = require('knex');
const router = require('../../../src/endpoints/customer/customer-router');

describe('full client profile history', () => {
   it('returns byte-identical JSON for identity and gzip across the complete job history', async () => {
      const jobs = Array.from({ length: 1200 }, (_, i) => ({
         customer_job_id: i + 1, parent_job_id: i ? 1 : null, customer_id: 7, billing_entity_id: 3,
         job_description: 'Annual review', current_job_total: String(i * 10)
      }));
      const db = knex({ client: 'pg' });
      db.client.runner = q => ({ run: async () => {
         const sql = q.toSQL().sql;
         if (sql.includes('from "customer_jobs"')) return jobs;
         if (sql.includes('from "customers"')) return [{ customer_id: 7 }];
         return [];
      } });
      const route = router.stack.find(layer => layer.route?.path.startsWith('/activeCustomers/customerByID/')).route;
      const handler = route.stack.find(layer => layer.method === 'get').handle;
      const run = async encoding => {
         const req = Object.create(express.request);
         Object.assign(req, { headers: { 'accept-encoding': encoding }, params: { accountID: '1', customerID: '7' },
            query: {}, app: { get: () => db } });
         const res = { set(headers) { this.headers = headers; return this; }, vary(header) { this.varies = header; },
            send(body) { this.body = body; } };
         await handler(req, res);
         expect(res.varies).to.equal('Accept-Encoding');
         return res;
      };
      const plain = await run('identity, gzip;q=0'), gzip = await run('gzip');
      expect(plain.body.customerJobData.customerJobs).to.have.length(jobs.length);
      expect(gzip.headers['Content-Encoding']).to.equal('gzip');
      expect(gunzipSync(gzip.body).toString()).to.equal(JSON.stringify(plain.body));
   });
});
