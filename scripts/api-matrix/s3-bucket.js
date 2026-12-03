'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isIPv4 } = require('node:net');
const { S3Client, CreateBucketCommand, PutObjectCommand, ListObjectsV2Command,
   CopyObjectCommand, DeleteObjectsCommand, DeleteBucketCommand } = require('@aws-sdk/client-s3');
const { PAYMENTS_PENDING_PREFIX } = require('../../src/endpoints/pendingPayments/pendingPayments-service');

function endpoint(raw) {
   const match = /^http:\/\/(localhost|127\.[\d.]+|\[::1\])(?::([1-9]\d{0,4}))?\/?$/.exec(raw);
   if (!match || match[0] !== raw || (match[1].startsWith('127.') && !isIPv4(match[1])) || Number(match[2]) > 65535) {
      throw Error('MATRIX_S3_ENDPOINT must be a loopback HTTP origin');
   }
   // Pin localhost to a numeric address before handing it to either S3 client.
   return new URL(raw.replace('localhost', '127.0.0.1')).origin;
}

function bucketName(runId, caseId) {
   const valid = id => typeof id === 'string' && id.length === 16 && /^[0-9a-f]+$/.test(id);
   if (!valid(runId) || (caseId !== undefined && !valid(caseId))) throw Error('Invalid matrix bucket ID');
   return 'ds2-api-matrix-' + runId + (caseId === undefined ? '' : '-' + caseId);
}

async function operate(command, runId, caseId) {
   const Bucket = bucketName(runId, caseId);
   const env = process.env;
   if (!env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) throw Error('Missing local object store credentials');
   const client = new S3Client({ endpoint: endpoint(env.S3_ENDPOINT), region: 'us-east-1', forcePathStyle: true,
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY } });
   const marker = path.join(env.DB_DEV_HOST, 'buckets', caseId || 'main');
   try {
      if (command === 'empty-and-delete') {
         // Always drain the first page because deleting changes the listing.
         try {
            for (;;) {
               const page = await client.send(new ListObjectsV2Command({ Bucket }));
               if (!page.Contents?.length) break;
               const Objects = page.Contents.map(({ Key }) => ({ Key }));
               const deleted = await client.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects } }));
               if (deleted.Errors?.length) throw Error('Incomplete matrix bucket cleanup');
            }
            await client.send(new DeleteBucketCommand({ Bucket }));
         } catch (err) {
            if (err.name !== 'NoSuchBucket') throw err;
         }
         fs.rmSync(marker, { force: true });
         return;
      }
      if (command !== (caseId ? 'copy-for-case' : 'create')) throw Error('Invalid matrix bucket command');
      // Register before the request so exit cleanup can retry interrupted work.
      fs.writeFileSync(marker, '', { flag: 'wx' });
      try {
         await client.send(new CreateBucketCommand({ Bucket }));
      } catch (err) {
         if (err.$metadata?.httpStatusCode === 409) fs.unlinkSync(marker);
         throw err;
      }
      if (!caseId) {
         await client.send(new PutObjectCommand({ Bucket, Key: PAYMENTS_PENDING_PREFIX + '/matrix.pdf', Body: '%PDF-1.4\n%%EOF\n' }));
      } else {
         const source = bucketName(runId);
         let token;
         do {
            const page = await client.send(new ListObjectsV2Command({ Bucket: source, ContinuationToken: token }));
            for (const { Key } of page.Contents || []) {
               const CopySource = source + '/' + Key.split('/').map(encodeURIComponent).join('/');
               await client.send(new CopyObjectCommand({ Bucket, Key, CopySource }));
            }
            token = page.NextContinuationToken;
         } while (token);
      }
      return Bucket;
   } finally {
      client.destroy();
   }
}

module.exports = { endpoint, bucketName, operate };
if (require.main === module) {
   operate(...process.argv.slice(2)).then(bucket => { if (bucket) console.log(bucket); })
      .catch(() => { console.error('Matrix bucket operation failed'); process.exitCode = 1; });
}
