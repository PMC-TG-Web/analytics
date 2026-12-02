import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { canAccessPayroll } from '../src/lib/payrollAccess.ts';
import { decryptPayroll, encryptPayroll, payrollArchiveKey, validPayrollArchive } from '../src/lib/payrollArchive.ts';
import { apiPagePermissions } from '../src/lib/independentPagePermissions.js';

const synthetic = {
  employees: [{ id: 'one', name: 'Alex Sample', ssn: '123-45-6789' }],
  paychecks: [{ id: 'check-1', employeeId: 'one', payDate: '2026-01-09', lines: [
    { section: 'earnings', item: 'Wages', amount: 100 },
    { section: 'taxes', item: 'Federal Withholding', amount: -10 },
  ] }],
};

test('full SSNs survive authenticated encryption and tampering is rejected', () => {
  const key = randomBytes(32);
  const plaintext = JSON.stringify(synthetic);
  const archive = encryptPayroll(plaintext, key);
  assert.ok(!archive.includes(synthetic.employees[0].ssn));
  assert.equal(decryptPayroll(archive, key), plaintext);
  assert.notEqual(encryptPayroll(plaintext, key), archive);
  const parts = archive.split('.');
  const bytes = Buffer.from(parts[3], 'base64');
  bytes[0] ^= 1;
  parts[3] = bytes.toString('base64');
  assert.throws(() => decryptPayroll(parts.join('.'), key));
  assert.throws(() => decryptPayroll(archive, randomBytes(32)));
  assert.throws(() => payrollArchiveKey(undefined), /not configured/);
  assert.deepEqual(payrollArchiveKey(key.toString('base64')), key);
});

test('only approved users can access payroll, independent of other roles', () => {
  assert.equal(canAccessPayroll(null), false);
  assert.equal(canAccessPayroll('admin@example.invalid'), false);
  for (const email of [' TODD@PMCDECOR.COM ', 'david@pmcdecor.com', 'jane@pmcdecor.com']) {
    assert.equal(canAccessPayroll(email), true);
  }
  assert.deepEqual(apiPagePermissions('/api/accounting/pay-stubs', 'POST'), ['page:/accounting/pay-stubs']);
});

test('archive validation rejects missing employees and malformed payroll lines', () => {
  assert.equal(validPayrollArchive(synthetic), true);
  assert.equal(validPayrollArchive({ ...synthetic, employees: [] }), false);
  assert.equal(validPayrollArchive({ ...synthetic, paychecks: [{ ...synthetic.paychecks[0], employeeId: 'missing' }] }), false);
  assert.equal(validPayrollArchive({ ...synthetic, paychecks: [{ ...synthetic.paychecks[0], lines: [{ section: 'unknown', item: 'Wages', amount: 2 }] }] }), false);
});
