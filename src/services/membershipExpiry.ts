/** A payment may extend coverage, but activation of a class must never shorten it. */
export function membershipPaymentExpiry(
  current: Date | null,
  coverage: Date | null | undefined,
  paidAt = new Date()
): Date {
  // Kigali has a fixed UTC+02 offset. The December joining rule must not depend
  // on the server's timezone, and applies to existing members paying a class fee too.
  const local = new Date(paidAt.getTime() + 2 * 60 * 60 * 1000);
  const year = local.getUTCFullYear() + (local.getUTCMonth() === 11 ? 1 : 0);
  const purchased = coverage ?? new Date(Date.UTC(year, 11, 31, 23, 59, 59));
  return current && current > purchased ? current : purchased;
}
