export function canAccessCrewScorecard(email: string | null | undefined): boolean {
  return email?.trim().toLowerCase() === 'todd@pmcdecor.com';
}
