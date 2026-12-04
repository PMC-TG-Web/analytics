import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('Windows backup verification rejects empty, corrupted and incomplete latest runs', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(path.join(tmpdir(), 'analytics-backup-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = path.join(root, '2026-12-04_00-00-00');
  mkdirSync(run);
  function artifact(file, content) {
    writeFileSync(path.join(run, file), content);
    return { file, bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') };
  }
  function verify(expected) {
    const env = { ...process.env };
    // Windows task scheduler starts Windows PowerShell with its own module path.
    delete env.PSModulePath;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-File', 'scripts/backup/verify-latest-backup.ps1', '-BackupRoot', root], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, expected);
  }
  const sql = artifact('database.sql', 'SELECT 1;');
  const manifest = dump => writeFileSync(path.join(run, 'manifest.json'), JSON.stringify({ artifacts: [sql, dump] }));
  manifest(artifact('database.dump', ''));
  verify(/requires a nonempty database.dump/);
  manifest(artifact('database.dump', 'invalid archive'));
  verify(/archive verification failed|pg_restore is required/);
  mkdirSync(path.join(root, '2026-12-05_00-00-00'));
  verify(/Manifest not found/);
});
