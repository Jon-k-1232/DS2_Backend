const assert = require('assert').strict;
const pg = require('pg');
const { prepareValue } = require('pg/lib/utils');
const { insertForUsers } = require('../../src/endpoints/notifications/notifications-service');

describe('timestamp audit for issue 102', () => {
   let previousZone;
   beforeEach(() => {
      previousZone = process.env.TZ;
      process.env.TZ = 'America/Phoenix';
   });
   afterEach(() => {
      if (previousZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousZone;
   });

   it('reproduces the two writer conventions with the installed pg driver', () => {
      const instant = new Date('2026-12-03T12:00:00Z');
      // Database UTC default: the 1114 wire value contains no offset.
      const readPlain = pg.types.getTypeParser(1114, 'text');
      assert.equal(readPlain('2026-12-03 12:00:00').toISOString(), '2026-12-03T19:00:00.000Z');
      // JS-bound Date: PostgreSQL ignores the supplied offset for this type.
      assert.equal(prepareValue(instant), '2026-12-03T05:00:00.000-07:00');
      assert.equal(readPlain('2026-12-03 05:00:00').getTime(), instant.getTime());
   });

   it('serializes a timestamptz from the UTC database clock at its UTC instant', () => {
      const readInstant = pg.types.getTypeParser(pg.types.builtins.TIMESTAMPTZ, 'text');
      const createdAt = readInstant('2026-12-03 00:05:06.123456+00');
      assert.equal(createdAt.toISOString(), '2026-12-03T00:05:06.123Z');
   });

   it('preserves JS creation and expiry instants bound by the bulk notification writer', async () => {
      const db = () => ({ insert: rows => ({ returning: () => rows }) });
      const [row] = await insertForUsers(db, {
         accountId: 1, userIds: [1], title: 'Tracker processed', type: 'tracker_upload_processed'
      });
      for (const instant of [row.created_at, row.expires_at]) {
         assert.ok(instant instanceof Date);
         const parameter = prepareValue(instant);
         assert.match(parameter, /-07:00$/);
         assert.equal(Date.parse(parameter), instant.getTime());
      }
   });
});
