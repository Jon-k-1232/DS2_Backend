'use strict';
const assert = require('node:assert/strict');
const { readHandler, currentSignal } = require('../../src/utils/readCancellation');

describe('readHandler robustness', () => {
   it('treats a request whose signal getter throws as never cancelled', async () => {
      const req = { get signal() { throw new TypeError("Cannot read properties of undefined (reading 'signal')"); } };
      let seen = 'unset';
      await readHandler(async () => { seen = currentSignal(); })(req, {});
      assert.equal(seen, undefined);
   });

   it('treats a plain request with no signal as never cancelled', async () => {
      assert.equal(await readHandler(async () => 'ok')({}, {}), 'ok');
   });

   it('forwards arguments untouched and preserves arity', async () => {
      const two = readHandler(async (req, res) => [req, res].length);
      assert.equal(two.length, 2);
      let args;
      await readHandler(function () { args = [...arguments]; })({}, {});
      assert.equal(args.length, 2);
      const next = () => {};
      await readHandler((req, res, n) => { args = [n]; })({}, {}, next);
      assert.equal(args[0], next);
   });
});
