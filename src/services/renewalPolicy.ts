import { Prisma } from '@prisma/client';
import { addMembershipYears } from './membershipExpiry';

export const RENEWAL_TIMEZONE = 'Africa/Kigali';
export const RENEWAL_CRON = '0 0,12 * * *';
const KIGALI_OFFSET_MS = 2 * 60 * 60 * 1000;

// Policy dates are local Kigali calendar boundaries, independent of the server timezone.
export function kigaliMonthStart(year: number, month: number): Date {
  return new Date(Date.UTC(year, month, 1) - KIGALI_OFFSET_MS);
}
function shiftMonths(date: Date, months: number): Date {
  const local = new Date(date.getTime() + KIGALI_OFFSET_MS);
  const day = local.getUTCDate();
  local.setUTCDate(1);
  local.setUTCMonth(local.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0)).getUTCDate();
  local.setUTCDate(Math.min(day, lastDay));
  return new Date(local.getTime() - KIGALI_OFFSET_MS);
}
export function renewalCycle(expiry: Date) {
  // Legacy imported year-end records retain their Kigali calendar-year deadline.
  const calendarYearEnd = expiry.getUTCMonth() === 11 && expiry.getUTCDate() === 31;
  const dueAt = calendarYearEnd ? kigaliMonthStart(expiry.getUTCFullYear() + 1, 0) : expiry;
  const noticeStart = calendarYearEnd ? kigaliMonthStart(expiry.getUTCFullYear(), 9) : shiftMonths(dueAt, -3);
  return { year: new Date(dueAt.getTime() + KIGALI_OFFSET_MS).getUTCFullYear(), dueAt, noticeStart, coverageUntil: calendarYearEnd ? new Date(kigaliMonthStart(expiry.getUTCFullYear() + 2, 0).getTime() - 1) : addMembershipYears(expiry) };
}
export function lateMonths(dueAt: Date, now: Date): number {
  if (now < dueAt) return 0;
  const localNow = new Date(now.getTime() + KIGALI_OFFSET_MS);
  const localDue = new Date(dueAt.getTime() + KIGALI_OFFSET_MS);
  let elapsed = (localNow.getUTCFullYear() - localDue.getUTCFullYear()) * 12 + localNow.getUTCMonth() - localDue.getUTCMonth();
  if (now < shiftMonths(dueAt, elapsed)) elapsed--;
  return Math.max(1, elapsed + 1);
}
export function lateFee(base: Prisma.Decimal | number | string, months: number) {
  const principal = new Prisma.Decimal(base);
  const penalty = principal.mul(months).mul('0.05').toDecimalPlaces(2);
  return { principal, penalty, total: principal.add(penalty) };
}
export function reminderStage(dueAt: Date, now: Date): number | null {
  if (now >= dueAt) return null;
  for (const stage of [1, 2, 3]) {
    if (now >= shiftMonths(dueAt, -stage)) return stage;
  }
  return null;
}
export function deactivationDate(dueAt: Date): Date {
  return addMembershipYears(dueAt);
}
export function renewalFundsCleared(invoice: { status: string | null; clearedAt?: Date | null; providerTransactionId?: string | null }): boolean {
  return invoice.status === 'Paid' || (invoice.status === 'Pending_Verification' && !!invoice.clearedAt && !!invoice.providerTransactionId);
}
