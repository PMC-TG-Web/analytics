import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { canAccessPayroll } from '../src/lib/payrollAccess.ts';
import { decryptPayroll, encryptPayroll, MAX_PAYROLL_BYTES, payrollArchiveKey, validPayrollArchive } from '../src/lib/payrollArchive.ts';
import { apiPagePermissions } from '../src/lib/independentPagePermissions.js';

const synthetic = {
  employees: [{ id: 'one', name: 'Alex Sample', ssn: '123-45-6789' }],
  paychecks: [{ id: 'check-1', employeeId: 'one', payDate: '2026-01-09', lines: [
    { section: 'earnings', item: 'Wages', amount: 100 },
    { section: 'taxes', item: 'Federal Withholding', amount: -10 },
  ] }],
};

function envelope(version, payload, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`analytics-payroll-archive:${version}`));
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  return [version, iv.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')].join('.');
}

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
  assert.throws(() => decryptPayroll(archive.replace(/^v2/, 'v1'), key));
});

test('legacy archives remain readable and can be re-encoded without changing payroll', () => {
  const key = randomBytes(32);
  const plaintext = JSON.stringify(synthetic);
  const legacy = envelope('v1', Buffer.from(plaintext), key);
  assert.equal(decryptPayroll(legacy, key), plaintext);
  const upgraded = encryptPayroll(decryptPayroll(legacy, key), key);
  assert.equal(decryptPayroll(upgraded, key), plaintext);
});

test('large multi-year payroll stays below the database proxy response limit', () => {
  const key = randomBytes(32);
  const history = {
    employees: synthetic.employees,
    paychecks: Array.from({ length: 4800 }, (_, index) => ({
      ...synthetic.paychecks[0], id: `check-${index}`,
      lines: Array.from({ length: 10 }, (_, line) => ({
        section: line ? 'taxes' : 'earnings', item: line ? `Employee tax ${line}` : 'Wages',
        qty: null, rate: null, amount: line ? -10 : 100,
      })),
    })),
  };
  const plaintext = JSON.stringify(history);
  assert.ok(Buffer.byteLength(plaintext) <= MAX_PAYROLL_BYTES);
  assert.ok(Buffer.byteLength(envelope('v1', Buffer.from(plaintext), key)) > 5_000_000);
  const compressed = encryptPayroll(plaintext, key);
  assert.ok(Buffer.byteLength(compressed) < 1_000_000);
  assert.equal(decryptPayroll(compressed, key), plaintext);
});

test('compressed archives cannot expand beyond the permitted plaintext size', () => {
  const key = randomBytes(32);
  const oversized = Buffer.alloc(MAX_PAYROLL_BYTES + 1, 'x');
  const compressed = envelope('v2', gzipSync(oversized), key);
  assert.throws(() => decryptPayroll(compressed, key));
  assert.throws(() => encryptPayroll(oversized.toString('utf8'), key), /size limit/);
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
