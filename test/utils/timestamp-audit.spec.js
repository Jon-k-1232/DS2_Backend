const assert = require('assert').strict;
const pg = require('pg');

describe('timestamp audit for issue 102', () => {
   it('reproduces the two writer conventions with the installed pg driver', () => {
      const previousZone = process.env.TZ;
      try {
         process.env.TZ = 'America/Phoenix';
         const instant = new Date('2026-12-03T12:00:00Z');
         // Database UTC default: the 1114 wire value contains no offset.
         const readPlain = pg.types.getTypeParser(1114, 'text');
         assert.equal(readPlain('2026-12-03 12:00:00').toISOString(), '2026-12-03T19:00:00.000Z');
         // JS-bound Date: PostgreSQL ignores the supplied offset for this type.
         const parameter = require('pg/lib/utils').prepareValue(instant);
         assert.equal(parameter, '2026-12-03T05:00:00.000-07:00');
         assert.equal(readPlain('2026-12-03 05:00:00').getTime(), instant.getTime());
      } finally {
         if (previousZone === undefined) delete process.env.TZ;
         else process.env.TZ = previousZone;
      }
   });
});
