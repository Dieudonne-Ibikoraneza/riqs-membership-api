import { Prisma } from '@prisma/client';

export const RENEWAL_TIMEZONE = 'Africa/Kigali';
export const RENEWAL_CRON = '0 0,12 * * *';
const KIGALI_OFFSET_MS = 2 * 60 * 60 * 1000;

// Policy dates are local Kigali calendar boundaries, independent of the server timezone.
export function kigaliMonthStart(year: number, month: number): Date {
  return new Date(Date.UTC(year, month, 1) - KIGALI_OFFSET_MS);
}
export function renewalCycle(expiry: Date) {
  // Existing expiry dates encode the membership calendar year in UTC (31 December).
  const year = expiry.getUTCFullYear() + 1;
  return { year, dueAt: kigaliMonthStart(year, 0), noticeStart: kigaliMonthStart(year - 1, 9), coverageUntil: new Date(kigaliMonthStart(year + 1, 0).getTime() - 1) };
}
export function lateMonths(dueAt: Date, now: Date): number {
  if (now < dueAt) return 0;
  const localNow = new Date(now.getTime() + KIGALI_OFFSET_MS);
  const localDue = new Date(dueAt.getTime() + KIGALI_OFFSET_MS);
  return Math.max(1, (localNow.getUTCFullYear() - localDue.getUTCFullYear()) * 12 + localNow.getUTCMonth() - localDue.getUTCMonth() + 1);
}
export function lateFee(base: Prisma.Decimal | number | string, months: number) {
  const principal = new Prisma.Decimal(base);
  const penalty = principal.mul(months).mul('0.05').toDecimalPlaces(2);
  return { principal, penalty, total: principal.add(penalty) };
}
export function reminderStage(dueAt: Date, now: Date): number | null {
  const localDue = new Date(dueAt.getTime() + KIGALI_OFFSET_MS);
  const year = localDue.getUTCFullYear();
  if (now >= dueAt) return null;
  if (now >= kigaliMonthStart(year - 1, 11)) return 1;
  if (now >= kigaliMonthStart(year - 1, 10)) return 2;
  if (now >= kigaliMonthStart(year - 1, 9)) return 3;
  return null;
}
export function deactivationDate(dueAt: Date): Date {
  const local = new Date(dueAt.getTime() + KIGALI_OFFSET_MS);
  return kigaliMonthStart(local.getUTCFullYear() + 1, local.getUTCMonth());
}
export function renewalFundsCleared(invoice: { status: string | null; clearedAt?: Date | null; providerTransactionId?: string | null }): boolean {
  return invoice.status === 'Paid' || (invoice.status === 'Pending_Verification' && !!invoice.clearedAt && !!invoice.providerTransactionId);
}
