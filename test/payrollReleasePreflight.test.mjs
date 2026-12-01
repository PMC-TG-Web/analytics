import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validatePayrollRelease } from '../src/lib/payrollReleasePreflight.ts';

const url = 'postgresql://example.invalid/payroll';
const hash = createHash('sha256').update(url).digest('hex');
const names = ['previous', '20261201140000_payroll_archive'];
const migrations = [{ migration_name: 'previous', finished_at: new Date(), rolled_back_at: null }];
const owner = [{ isActive: true, permissions: ['OWNER'] }];

test('payroll release requires the intended database, clean migrations and owner access', () => {
  assert.doesNotThrow(() => validatePayrollRelease(url, hash, names, migrations, owner));
  assert.throws(() => validatePayrollRelease(url, '0'.repeat(64), names, migrations, owner), /database/);
  assert.throws(() => validatePayrollRelease(url, hash, [...names, 'other'], migrations, owner), /migrations/);
  assert.throws(() => validatePayrollRelease(url, hash, names, [...migrations, { migration_name: 'failed', finished_at: null, rolled_back_at: null }], owner), /migrations/);
  assert.doesNotThrow(() => validatePayrollRelease(url, hash, names, migrations, [{ isActive: true, permissions: ['ADMIN'] }]));
  for (const accounts of [[], [{ isActive: false, permissions: ['OWNER'] }], [owner[0], owner[0]]]) {
    assert.throws(() => validatePayrollRelease(url, hash, names, migrations, accounts), /owner/);
  }
});
