'use strict';

function accountAllowed(accountId) {
   const flag = process.env.TIME_TRACKER_AI_FEATURE_FLAG;
   if (flag === 'on') return true;
   if (flag !== 'test' || !Number.isSafeInteger(Number(accountId)) || Number(accountId) <= 0) return false;
   return (process.env.TIME_TRACKER_AI_TEST_ACCOUNT_IDS || '').split(',').some(id => Number(id.trim()) === Number(accountId));
}

function externalAiAllowed(accountId) {
   return process.env.AWS_PROFILE !== 'ds2-sandbox-no-aws' && accountAllowed(accountId);
}

module.exports = { accountAllowed, externalAiAllowed };
