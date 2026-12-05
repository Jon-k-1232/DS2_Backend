// Scope policy changes to suites with stubbed AI clients.
function setTrackerAiEnv(flag, profile = 'unit-test', accounts = '') {
   const changes = { TIME_TRACKER_AI_FEATURE_FLAG: flag, AWS_PROFILE: profile, TIME_TRACKER_AI_TEST_ACCOUNT_IDS: accounts };
   const before = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
   Object.assign(process.env, changes);
   return () => {
      for (const [key, value] of Object.entries(before)) {
         if (value === undefined) delete process.env[key];
         else process.env[key] = value;
      }
   };
}

function enableStubbedTrackerAi() {
   let restore;
   beforeEach(() => { restore = setTrackerAiEnv('on'); });
   afterEach(() => restore());
}

function allowStubbedTrackerAccount(accountId) {
   return setTrackerAiEnv('test', 'integration-test', String(accountId));
}

module.exports = { setTrackerAiEnv, enableStubbedTrackerAi, allowStubbedTrackerAccount };
