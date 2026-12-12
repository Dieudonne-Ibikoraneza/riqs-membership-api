import type { ApplicationStatus, MembershipCategory, Prisma } from '@prisma/client';

type ProcessingFeeCategory = Pick<MembershipCategory, 'categoryName' | 'categoryCode' | 'processingFee'> & Partial<Pick<MembershipCategory, 'currency'>>;

export function isProcessingFeeWaived(category: ProcessingFeeCategory): boolean {
  const name = category.categoryName.toLowerCase();
  return name.includes('route 3') || name.includes('route 4') || ['QST', 'PQS'].includes(category.categoryCode);
}

export function requiredProcessingFeeAmount(category: ProcessingFeeCategory): number {
  return isProcessingFeeWaived(category) ? 0 : Number(category.processingFee);
}

export function processingFeeClearanceWhere(
  category: ProcessingFeeCategory
): Pick<Prisma.ApplicationWhereInput, 'category' | 'financialTransactions'> {
  const amount = requiredProcessingFeeAmount(category);
  if (amount <= 0) return {};

  return {
    category: { processingFee: amount },
    financialTransactions: { some: { txType: 'Processing_Fee', status: 'Paid', amount, currency: category.currency || 'RWF' } }
  };
}

export function processingFeeSubmissionWhere(applicationId: string, amount: number, currency = 'RWF'): Prisma.FinancialTransactionWhereInput {
  return {
    applicationId,
    txType: 'Processing_Fee',
    amount,
    currency,
    OR: [
      { status: 'Paid' },
      {
        status: 'Pending_Verification',
        providerTransactionId: null,
        paymentMethod: { in: ['Manual_Payment', 'Bank_Transfer', 'Manual_Cash'] },
        receiptUrl: { not: null }
      }
    ]
  };
}

export function processingFeeRequiresFailedRetry(status: ApplicationStatus | null): boolean | null {
  if (status === 'Draft' || status === 'Correction_Required') return false;
  if (status === 'Pending' || status === 'Under_Review' || status === 'Pending_Approval') return true;
  return null;
}
