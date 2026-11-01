import { Prisma } from '@prisma/client';
import { renewalCycle, lateFee, lateMonths } from './renewalPolicy';

export type InvoiceItem = { description: string; quantity: number; unitAmount: number; amount: number };

type MembershipPayment = {
  txType: string;
  status: string | null;
  clearedAt?: Date | null;
  providerTransactionId?: string | null;
  membershipYears?: number | null;
};

// Count payments, never time elapsed since joining. A gateway-confirmed renewal counts
// even while its CPD report awaits review; an uploaded, unverified receipt does not.
export function paidMembershipYears(payments: MembershipPayment[]): number {
  return payments.reduce((years, payment) => {
    const cleared = payment.status === 'Paid' ||
      (payment.status === 'Pending_Verification' && !!payment.providerTransactionId && !!payment.clearedAt);
    if (!cleared) return years;
    return years + (payment.membershipYears ??
      (['First_Year_Fee', 'Annual_Renewal'].includes(payment.txType) ? 1 : 0));
  }, 0);
}

export function upgradeInvoiceItems(yearsPaid: number, annualFee: number, apcStampFee: number): InvoiceItem[] {
  const missingYears = Math.max(0, 2 - yearsPaid);
  const items: InvoiceItem[] = [];
  for (let year = 2 - missingYears + 1; year <= 2; year++) {
    items.push({ description: `${year === 1 ? 'First' : 'Second'} year membership fee`, quantity: 1, unitAmount: annualFee, amount: annualFee });
  }
  items.push({ description: 'APC + Stamp Fee', quantity: 1, unitAmount: apcStampFee, amount: apcStampFee });
  return items;
}

export function invoiceHtml(reference: string, currency: string, items: InvoiceItem[]): string {
  return `<h3>Upgrade Invoice ${reference}</h3><table style="border-collapse:collapse;width:100%"><thead><tr><th align="left">Description</th><th align="right">Amount (${currency})</th></tr></thead><tbody>${items.map(item =>
    `<tr><td style="padding:8px 0">${item.description}</td><td align="right">${item.amount.toLocaleString()}</td></tr>`
  ).join('')}</tbody><tfoot><tr><th align="left">Total due</th><th align="right">${items.reduce((total, item) => total + item.amount, 0).toLocaleString()} ${currency}</th></tr></tfoot></table>`;
}

export async function createUpgradeInvoice(
  tx: Prisma.TransactionClient,
  assessmentId: string,
  application: { id: string; memberId: string; category: { annualRenewalFee: Prisma.Decimal; currency: string | null } },
  targetCategory: { stampFee: Prisma.Decimal | null; currency: string | null },
  membershipExpiresAt: Date | null
) {
  const existing = await tx.financialTransaction.findFirst({ where: { upgradeAssessmentId: assessmentId } });
  if (existing) return existing;
  const payments = await tx.financialTransaction.findMany({ where: { memberId: application.memberId } });
  // Prevent another payment rail from clearing a membership year after the invoice is priced.
  if (payments.some(p => ['First_Year_Fee', 'Annual_Renewal'].includes(p.txType) && p.status === 'Pending_Verification' && !p.clearedAt)) {
    throw new Error('MEMBERSHIP_PAYMENT_PENDING');
  }
  if ((application.category.currency || 'RWF') !== (targetCategory.currency || 'RWF')) throw new Error('UPGRADE_CURRENCY_MISMATCH');
  const missingYears = Math.max(0, 2 - paidMembershipYears(payments));
  const openRenewal = missingYears > 0 ? payments.find(p => p.txType === 'Annual_Renewal' && ['Unpaid', 'Failed'].includes(p.status ?? '')) : null;
  const items = upgradeInvoiceItems(2 - missingYears, Number(application.category.annualRenewalFee), Number(targetCategory.stampFee ?? 0));
  const cycle = missingYears > 0 && membershipExpiresAt ? renewalCycle(membershipExpiresAt) : null;
  // Preserve the quoted principal when folding an existing renewal into APC billing.
  const secondYear = openRenewal ? items.find(item => item.description === 'Second year membership fee') : null;
  if (secondYear && openRenewal) {
    const principal = Number(openRenewal.renewalBaseAmount ?? new Prisma.Decimal(openRenewal.amount).sub(openRenewal.lateFeeAmount ?? 0));
    secondYear.unitAmount = principal;
    secondYear.amount = principal;
  }
  const base = items.filter(item => /membership fee/i.test(item.description)).reduce((sum, item) => sum + item.amount, 0);
  const months = cycle ? lateMonths(openRenewal?.renewalDueAt ?? cycle.dueAt, new Date()) : 0;
  const penalty = lateFee(base, months).penalty;
  if (months) items.push({ description: `Late renewal fee (5% × ${months} overdue month${months === 1 ? '' : 's'})`, quantity: months, unitAmount: base * 0.05, amount: Number(penalty) });
  const amount = items.reduce((sum, item) => sum + item.amount, 0);
  const firstPayment = payments.filter(p => p.txType === 'First_Year_Fee' && p.status === 'Paid')
    .sort((a, b) => (a.clearedAt?.getTime() ?? 0) - (b.clearedAt?.getTime() ?? 0))[0];
  // Memberships use calendar years. Prepaying year two must survive activation of the upgrade.
  const firstYear = (firstPayment?.clearedAt ?? firstPayment?.createdAt ?? new Date()).getUTCFullYear();
  const coverageUntil = missingYears > 0
    ? new Date(Math.max(membershipExpiresAt?.getTime() ?? 0, Date.UTC(firstYear + 1, 11, 31, 23, 59, 59), cycle?.coverageUntil.getTime() ?? 0, openRenewal?.membershipCoverageUntil?.getTime() ?? 0))
    : membershipExpiresAt;
  const data = {
    memberId: application.memberId,
    applicationId: application.id,
    amount,
    currency: targetCategory.currency || 'RWF',
    txType: 'Stamp_Fee' as const,
    transactionReference: `APC-UPG-${assessmentId}`,
    status: 'Unpaid' as const,
    upgradeAssessmentId: assessmentId,
    invoiceItems: items,
    membershipYears: missingYears,
    renewalYear: cycle ? openRenewal?.renewalYear ?? cycle.year : null,
    renewalDueAt: cycle ? openRenewal?.renewalDueAt ?? cycle.dueAt : null,
    renewalBaseAmount: cycle ? base : null,
    lateFeeMonths: months,
    lateFeeAmount: Number(penalty),
    membershipCoverageUntil: coverageUntil,
    providerTransactionId: null,
    rejectionReason: null,
    paymentMethod: null,
    receiptUrl: null,
    cpdDocumentUrl: null,
    clearedAt: null,
    verifiedByEmail: null
  };
  // The cron may already have invoiced this renewal. Reuse that open obligation
  // so the member cannot pay the same second membership year twice.
  return openRenewal
    ? tx.financialTransaction.update({ where: { id: openRenewal.id }, data })
    : tx.financialTransaction.create({ data });
}
