'use strict';

function accountAllowed(accountId) {
   const flag = process.env.TIME_TRACKER_AI_FEATURE_FLAG;
   if (flag === 'on') return true;
   if (flag !== 'test' || !Number.isSafeInteger(Number(accountId)) || Number(accountId) <= 0) return false;
   return (process.env.TIME_TRACKER_AI_TEST_ACCOUNT_IDS || '').split(',').some(id => Number(id.trim()) === Number(accountId));
}

function externalAiAllowed(accountId, feature) {
   if (process.env.AWS_PROFILE === 'ds2-sandbox-no-aws') return false;
   if (feature === 'account_audit_narrative') return true;
   // The boot probe sends a fixed ping before any tracker account is selected.
   if (feature === 'smoke_test') return ['on', 'test'].includes(process.env.TIME_TRACKER_AI_FEATURE_FLAG);
   return accountAllowed(accountId);
}

module.exports = { accountAllowed, externalAiAllowed };
