import fs from 'node:fs';
import { ensureServerBinary } from './harness';

/**
 * Clears the previous run's evidence shards and prebuilds `mexe-server` once before parallel
 * workers start, so workers spawn the native binary directly without Cargo build-lock contention.
 */
export default function globalSetup(): void {
  for (const dir of ['verify-multiplayer-log-parts', 'verify-lobby-log-parts']) {
    fs.rmSync(`docs/screenshots/${dir}`, { force: true, recursive: true });
  }
  ensureServerBinary();
}
