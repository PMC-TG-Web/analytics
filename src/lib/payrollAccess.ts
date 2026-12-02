/** Private rollout: permission grants and administrator roles do not broaden access. */
const PAYROLL_USERS = new Set(['todd@pmcdecor.com', 'david@pmcdecor.com', 'jane@pmcdecor.com']);

export function canAccessPayroll(email: string | null | undefined): boolean {
  return typeof email === 'string' && PAYROLL_USERS.has(email.trim().toLowerCase());
}
