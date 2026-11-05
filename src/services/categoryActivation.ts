import { Prisma } from '@prisma/client';
import { addMembershipYears } from './membershipExpiry';

export async function createCategoryActivationInvoice(tx: Prisma.TransactionClient, assessmentId: string, applicationId: string, memberId: string, category: { categoryName: string; annualRenewalFee: Prisma.Decimal; currency: string | null }, coverage: Date | null) {
  const existing = await tx.financialTransaction.findFirst({ where: { categoryActivationAssessmentId: assessmentId } });
  if (existing) return existing;
  const amount = Number(category.annualRenewalFee);
  // The prepaid next year may already be invoiced. Reuse that open obligation
  // at the approved destination category's rate instead of billing the same year twice.
  const renewal = await tx.financialTransaction.findFirst({ where: {
    memberId, txType: 'Annual_Renewal', status: { in: ['Unpaid', 'Failed'] }
  }, orderBy: { createdAt: 'asc' } });
  const data = {
    memberId, applicationId, categoryActivationAssessmentId: assessmentId,
    txType: 'First_Year_Fee' as const, amount, currency: category.currency || 'RWF',
    transactionReference: `CATEGORY-ACT-${assessmentId}`, status: amount === 0 ? 'Paid' as const : 'Unpaid' as const,
    renewalYear: null, renewalDueAt: null, renewalBaseAmount: null, lateFeeAmount: 0, lateFeeMonths: 0,
    providerTransactionId: null, paymentMethod: null, receiptUrl: null, cpdDocumentUrl: null, rejectionReason: null, verifiedByEmail: null,
    clearedAt: amount === 0 ? new Date() : null, membershipYears: 1,
    membershipCoverageUntil: addMembershipYears(coverage ?? new Date()),
    invoiceItems: [{ description: `${category.categoryName} annual membership fee — credential activation`, quantity: 1, unitAmount: amount, amount }]
  };
  return renewal ? tx.financialTransaction.update({ where: { id: renewal.id }, data })
    : tx.financialTransaction.create({ data });
}
