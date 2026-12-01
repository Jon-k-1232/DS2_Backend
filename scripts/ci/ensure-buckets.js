/* eslint-disable no-console */
// Waits for the S3-compatible service (MinIO) from .env.local and makes sure the three
// sandbox buckets exist. Usage: node scripts/ci/ensure-buckets.js
const dotenv = require('dotenv');
const { S3Client, ListBucketsCommand, CreateBucketCommand } = require('@aws-sdk/client-s3');

const BUCKETS = ['ds2-local', 'ds2-clean', 'ds2-scenarios'];
const env = dotenv.config({ path: '.env.local' }).parsed || {};
const endpoint = env.S3_ENDPOINT;
if (!endpoint || !/^http:\/\/(127\.0\.0\.1|localhost):/.test(endpoint)) {
   console.error(`Refusing to create buckets: S3_ENDPOINT must be a loopback http URL (got "${endpoint}").`);
   process.exit(2);
}

const s3 = new S3Client({
   region: env.S3_REGION || 'us-east-1',
   endpoint,
   forcePathStyle: true,
   credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY }
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
   let existing;
   for (let attempt = 1; attempt <= 30; attempt++) {
      try {
         existing = new Set(((await s3.send(new ListBucketsCommand({}))).Buckets || []).map(b => b.Name));
         break;
      } catch (err) {
         if (attempt === 30) throw new Error(`S3 service at ${endpoint} never became ready: ${err.message}`);
         await sleep(2000);
      }
   }
   for (const bucket of BUCKETS) {
      if (existing.has(bucket)) console.log(`bucket ${bucket}: exists`);
      else {
         await s3.send(new CreateBucketCommand({ Bucket: bucket }));
         console.log(`bucket ${bucket}: created`);
      }
   }
})().catch(err => {
   console.error(err.message || err);
   process.exit(1);
});
