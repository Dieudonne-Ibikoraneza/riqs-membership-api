/** Imported roster members remain covered through December 31 of the import year in Kigali. */
export function importMembershipExpiry(now = new Date()): Date {
  const offset = 2 * 60 * 60 * 1000;
  const year = new Date(now.getTime() + offset).getUTCFullYear();
  return new Date(Date.UTC(year + 1, 0, 1) - offset - 1);
}
