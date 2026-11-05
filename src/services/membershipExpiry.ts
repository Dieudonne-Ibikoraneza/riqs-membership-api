/** Shift a coverage date by whole years, clamping leap day to February 28. */
export function addMembershipYears(date: Date, years = 1): Date {
  const offset = 2 * 60 * 60 * 1000;
  const result = new Date(date.getTime() + offset);
  const month = result.getUTCMonth();
  result.setUTCFullYear(result.getUTCFullYear() + years);
  if (result.getUTCMonth() !== month) result.setUTCDate(0);
  return new Date(result.getTime() - offset);
}

/** Quoted coverage is authoritative; a membership payment buys one additional year. */
export function membershipPaymentExpiry(
  current: Date | null,
  coverage: Date | null | undefined,
  approvedAt = new Date()
): Date {
  const purchased = coverage ?? addMembershipYears(current ?? approvedAt);
  return current && current > purchased ? current : purchased;
}
