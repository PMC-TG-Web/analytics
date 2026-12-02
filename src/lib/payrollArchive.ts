import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const MAX_RECORDS = 100_000;
export const MAX_PAYROLL_BYTES = 5_000_000;

export function payrollArchiveKey(value: string | undefined): Buffer {
  const source = (value || '').trim();
  if (!KEY_PATTERN.test(source)) throw new Error('Payroll encryption key is not configured.');
  const key = Buffer.from(source, 'base64');
  if (key.length !== 32 || key.toString('base64') !== source) throw new Error('Payroll encryption key is invalid.');
  return key;
}

export function encryptPayroll(plaintext: string, key: Buffer): string {
  if (Buffer.byteLength(plaintext, 'utf8') > MAX_PAYROLL_BYTES) throw new Error('Payroll archive exceeds the size limit.');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('analytics-payroll-archive:v2'));
  const ciphertext = Buffer.concat([cipher.update(gzipSync(plaintext)), cipher.final()]);
  return ['v2', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')].join('.');
}

export function decryptPayroll(envelope: string, key: Buffer): string {
  const parts = envelope.split('.');
  if (parts.length !== 4 || !['v1', 'v2'].includes(parts[0])) throw new Error('Unsupported payroll archive.');
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid payroll archive.');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`analytics-payroll-archive:${parts[0]}`));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]);
  return (parts[0] === 'v2' ? gunzipSync(plaintext, { maxOutputLength: MAX_PAYROLL_BYTES }) : plaintext).toString('utf8');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function optionalNumber(value: unknown): boolean {
  return value == null || value === '' || (typeof value === 'number' && Number.isFinite(value));
}

export function validPayrollArchive(data: unknown): boolean {
  if (!isObject(data) || !Array.isArray(data.employees) || !Array.isArray(data.paychecks)) return false;
  if (!data.employees.length || !data.paychecks.length || data.employees.length > MAX_RECORDS || data.paychecks.length > MAX_RECORDS) return false;
  const employeeIds = new Set<string>();
  for (const employee of data.employees) {
    if (!isObject(employee) || typeof employee.id !== 'string' || !employee.id.trim() ||
        typeof employee.name !== 'string' || !employee.name.trim() || employeeIds.has(employee.id)) return false;
    if (employee.ssn != null && typeof employee.ssn !== 'string') return false;
    employeeIds.add(employee.id);
  }
  const checkIds = new Set<string>();
  let lineCount = 0;
  for (const check of data.paychecks) {
    if (!isObject(check) || typeof check.employeeId !== 'string' || !employeeIds.has(check.employeeId) ||
        typeof check.payDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(check.payDate) ||
        !Array.isArray(check.lines) || !optionalNumber(check.netPay)) return false;
    if (check.id != null) {
      if (typeof check.id !== 'string' || !check.id || checkIds.has(check.id)) return false;
      checkIds.add(check.id);
    }
    lineCount += check.lines.length;
    if (lineCount > MAX_RECORDS) return false;
    for (const line of check.lines) {
      if (!isObject(line) || !['earnings', 'deductions', 'taxes', 'adjustments'].includes(String(line.section)) ||
          typeof line.item !== 'string' || !line.item.trim() ||
          !optionalNumber(line.amount) || !optionalNumber(line.qty) || !optionalNumber(line.rate) || !optionalNumber(line.ytd)) return false;
    }
  }
  return true;
}
