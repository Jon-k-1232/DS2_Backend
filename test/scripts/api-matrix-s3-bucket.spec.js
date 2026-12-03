'use strict';

const assert = require('node:assert/strict');
const { endpoint, bucketName } = require('../../scripts/api-matrix/s3-bucket');

describe('API matrix S3 buckets (offline)', function () {
   it('pins localhost and accepts only loopback HTTP origins', function () {
      assert.equal(endpoint('http://localhost:9000/'), 'http://127.0.0.1:9000');
      for (const origin of ['http://127.0.0.1:9000', 'http://127.0.1.2', 'http://[::1]:9000']) {
         assert.equal(endpoint(origin), origin);
      }
      for (const raw of [undefined, 'https://127.0.0.1', 'http://192.0.2.1', 'http://[::2]', 'http://127.1',
         'http://127.0.0.1.example.test', 'http://localhost@example.test', 'http://foo@localhost',
         'http://localhost/path', 'http://localhost?', 'http://localhost#', 'http://localhost:65536',
         'http://127.0.0.999', 'http://localhost\n']) assert.throws(() => endpoint(raw));
   });

   it('scopes distinct base and case bucket names to a single run', function () {
      const run = '0123456789abcdef';
      const probe = 'fedcba9876543210';
      assert.equal(bucketName(run), 'ds2-api-matrix-' + run);
      assert.equal(bucketName(run, probe), bucketName(run) + '-' + probe);
      assert.notEqual(bucketName(run, probe), bucketName(probe, run));
      assert.ok(bucketName(run, probe).length <= 63);
      for (const invalid of ['', 'abc', '../another-bucket', run.toUpperCase(), run + '\n', null]) {
         assert.throws(() => bucketName(invalid));
         assert.throws(() => bucketName(run, invalid));
      }
   });
});
