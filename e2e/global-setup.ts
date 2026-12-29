import fs from 'node:fs';

/**
 * Runs once per `playwright test` invocation, before any worker starts. screenshot.spec.ts's
 * afterAll writes one shard per worker under docs/screenshots/verify-log-parts/ (no shared-file
 * merge, so concurrent workers never race); scripts/check-verify.mjs merges every shard into
 * verify-log.json. Clearing the parts dir here means a stale shard from a previous, separate run
 * can never survive to silently satisfy scripts/check-verify.mjs's EXPECTED_SHOTS gate.
 *
 * `npm run screenshot` (and the CI e2e job) invoke this file twice — first a serial `--workers=1`
 * pass over the `@perf` tests (which measure fps and would be skewed by parallel load), then a
 * parallel `--grep-invert @perf` pass with `MEXE_KEEP_VERIFY_LOG=1` so this clear is skipped and
 * its shards add to the `@perf` pass's instead of wiping them.
 */
export default function globalSetup(): void {
  if (process.env.MEXE_KEEP_VERIFY_LOG) return;
  fs.rmSync('docs/screenshots/verify-log.json', { force: true });
  fs.rmSync('docs/screenshots/verify-log-parts', { force: true, recursive: true });
}
