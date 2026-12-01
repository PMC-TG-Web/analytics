import { createHash } from 'node:crypto';
import { expandAssignedPermissions } from './permissions.ts';
import { updateIndependentPagePermission } from './independentPagePermissions.js';

type Migration = { migration_name: string; finished_at: Date | null; rolled_back_at: Date | null };
type Account = { isActive: boolean; permissions: string[] };

export function validatePayrollRelease(
  url: string,
  expectedHash: string,
  migrationNames: string[],
  migrations: Migration[],
  accounts: Account[],
) {
  const hash = createHash('sha256').update(url).digest('hex');
  if (!/^[a-f0-9]{64}$/.test(expectedHash) || hash !== expectedHash) {
    throw new Error('Production payroll release database does not match the verified target.');
  }
  const unresolved = migrations.filter(m => !m.finished_at && !m.rolled_back_at);
  const applied = new Set(migrations.filter(m => m.finished_at && !m.rolled_back_at).map(m => m.migration_name));
  const pending = migrationNames.filter(name => !applied.has(name));
  if (unresolved.length || pending.some(name => name !== '20261201140000_payroll_archive')) {
    throw new Error('Production payroll release has unrelated pending or failed migrations.');
  }
  const permissions = accounts.length === 1
    ? updateIndependentPagePermission(accounts[0].permissions, '/accounting/pay-stubs', true) : [];
  if (accounts.length !== 1 || !accounts[0].isActive ||
      !expandAssignedPermissions(permissions).includes('page:/accounting/pay-stubs')) {
    throw new Error('Production payroll release owner does not have active pay-stub access.');
  }
}
