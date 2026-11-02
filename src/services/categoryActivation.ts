import { Prisma } from '@prisma/client';

export async function createCategoryActivationInvoice(tx: Prisma.TransactionClient, assessmentId: string, applicationId: string, memberId: string, category: { categoryName: string; annualRenewalFee: Prisma.Decimal; currency: string | null }, coverage: Date | null) {
  const existing = await tx.financialTransaction.findFirst({ where: { categoryActivationAssessmentId: assessmentId } });
  if (existing) return existing;
  const amount = Number(category.annualRenewalFee);
  return tx.financialTransaction.create({ data: {
    memberId, applicationId, categoryActivationAssessmentId: assessmentId,
    txType: 'First_Year_Fee', amount, currency: category.currency || 'RWF',
    transactionReference: `CATEGORY-ACT-${assessmentId}`, status: amount === 0 ? 'Paid' : 'Unpaid',
    clearedAt: amount === 0 ? new Date() : null, membershipYears: 0,
    membershipCoverageUntil: coverage,
    invoiceItems: [{ description: `${category.categoryName} annual membership fee — credential activation`, quantity: 1, unitAmount: amount, amount }]
  } });
}
