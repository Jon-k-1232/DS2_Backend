const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
// payment_durability.py loads the real Lambda modules from the private sibling repo
// ../DS2_Lambdas, which GitHub Actions cannot check out. Skip, loudly, when it is absent.
// Only GitHub Actions may skip it (the repo is private there). Anywhere else a missing checkout
// FAILS, so the local release gate can never pass without having run these tests.
const lambdasRoot = process.env.DS2_LAMBDAS_DIR || path.resolve(__dirname, '../../../DS2_Lambdas');
const lambdaDir = path.join(lambdasRoot, 'Process_Payment_Images');
const skipInCi = process.env.GITHUB_ACTIONS === 'true' && !fs.existsSync(lambdasRoot);
const lambdasPresent = !skipInCi;
const skipNote = skipInCi ? ' [SKIPPED in GitHub Actions: the private DS2_Lambdas repo is not checked out]' : '';
if (skipInCi) console.warn(`[payment-durability] SKIPPED in CI: ${lambdasRoot} not found.`);
else if (!fs.existsSync(lambdaDir)) describe('payment-image Lambda durability prerequisites', () => it(`needs ${lambdaDir} (set DS2_LAMBDAS_DIR for a worktree)`, () => { throw new Error(`${lambdaDir} not found`); }));
const cases = {
 F5Cases: [
  'bad_middle_row_aborts_entire_batch_and_closes_resources',
  'failed_import_never_archives_or_deletes_source',
  'reports_only_committed_inserts_and_retry_is_idempotent',
  'commit_failure_keeps_pending_source_and_rolls_back',
  'missing_database_configuration_cannot_acknowledge_an_import'
 ],
 F6Cases: [
  'upload_failure_retains_pending_source_and_is_retryable',
  'head_failure_cannot_delete_pending_source',
  'wrong_archive_size_cannot_delete_pending_source',
  'missing_bucket_cannot_acknowledge_an_archive',
  'batch_keeps_failed_source_and_archives_other_committed_files',
  'redacted_pdf_is_verified_before_source_deletion',
  'image_archive_failure_also_preserves_pending_source',
  'lambda_handler_raises_for_async_event_retry'
 ]
};
const suiteFn = lambdasPresent ? describe : describe.skip;
for (const [suite, tests] of Object.entries(cases)) suiteFn(`${suite} payment-image Lambda durability (real Python modules, fake I/O)${skipNote}`, function () {
 this.timeout(10000);
 for (const test of tests) it(test, () => {
  const result = spawnSync('python3', [path.join(__dirname,'payment_durability.py'), `${suite}.test_${test}`],
   { encoding:'utf8', timeout:8000, env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'} });
  expect(result.error, 'Python subprocess').to.be.undefined;
  expect(result.status, result.stdout + result.stderr).to.equal(0);
 });
});
