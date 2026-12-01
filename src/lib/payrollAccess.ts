/** Private rollout: permission grants and administrator roles do not broaden access. */
export function canAccessPayroll(email: string | null | undefined): boolean {
  return typeof email === 'string' && email.trim().toLowerCase() === 'todd@pmcdecor.com';
}
