import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const HOOK = path.resolve(process.cwd(), '.githooks/pre-push');
const ZERO_OID = '0000000000000000000000000000000000000000';
const REAL_OID = '220a0ba4004d4a1775b8871275c8a4abfab3e180';
const PREV_OID = 'b5c27924004d4a1775b8871275c8a4abfab3e180';

describe('.githooks/pre-push', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function runHook(stdin: string): { status: number | null; npmCalls: string[] } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mexe-pre-push-'));
    tempDirs.push(dir);
    const logFile = path.join(dir, 'npm.log');
    const fakeNpm = path.join(dir, 'npm');
    fs.writeFileSync(
      fakeNpm,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\n`,
      { mode: 0o755 },
    );
    const res = spawnSync('/bin/sh', [HOOK], {
      input: stdin,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` },
    });
    const npmCalls = fs.existsSync(logFile)
      ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    return { status: res.status, npmCalls };
  }

  it('skips lint and test when pushing only branch deletions', () => {
    const stdin = [
      `(delete) ${ZERO_OID} refs/heads/chore/old-a ${REAL_OID}`,
      `(delete) ${ZERO_OID} refs/heads/chore/old-b ${PREV_OID}`,
    ].join('\n') + '\n';
    const res = runHook(stdin);
    expect(res.status).toBe(0);
    expect(res.npmCalls).toEqual([]);
  });

  it('runs lint and test when a push mixes a deletion with a branch update', () => {
    const stdin = [
      `(delete) ${ZERO_OID} refs/heads/chore/old-a ${PREV_OID}`,
      `refs/heads/main ${REAL_OID} refs/heads/main ${PREV_OID}`,
    ].join('\n') + '\n';
    const res = runHook(stdin);
    expect(res.status).toBe(0);
    expect(res.npmCalls).toEqual(['run lint', 'run test']);
  });

  it('runs lint and test on a normal branch push or empty stdin', () => {
    const push = runHook(`refs/heads/main ${REAL_OID} refs/heads/main ${PREV_OID}\n`);
    expect(push.status).toBe(0);
    expect(push.npmCalls).toEqual(['run lint', 'run test']);

    const manual = runHook('');
    expect(manual.status).toBe(0);
    expect(manual.npmCalls).toEqual(['run lint', 'run test']);
  });
});
