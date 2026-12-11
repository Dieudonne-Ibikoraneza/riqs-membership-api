import { randomUUID } from 'crypto';
import { FinancialTransaction, Prisma } from '@prisma/client';
import { prisma } from '../config/db';
import { processingFeeRequiresFailedRetry, requiredProcessingFeeAmount } from './processingFeeEligibility';

export class PaymentError extends Error {
  constructor(message: string, public status = 409, public transactionId?: string) { super(message); }
}

export function withPaymentLock<T>(memberId: string, operation: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(async tx => {
    // Every collection and manual submission for a member shares this database lock.
    await tx.$queryRaw`SELECT id FROM members WHERE id = ${memberId}::uuid FOR UPDATE`;
    return operation(tx);
  }, { timeout: 30000 });
}

export function assertInvoiceQuote(invoice: FinancialTransaction, amount: unknown, currency: unknown) {
  const submitted = Number(amount);
  if (!Number.isFinite(submitted) || submitted <= 0 || submitted !== Number(invoice.amount) || currency !== invoice.currency) {
    throw new PaymentError('The amount and currency must match the current invoice. Refresh your payments page.', 400);
  }
}

export async function assertPaymentDocument(tx: Prisma.TransactionClient, documentId: unknown, applicationId: string | null) {
  if (typeof documentId !== 'string' || !applicationId) throw new PaymentError('An uploaded payment document is required.', 400);
  const document = await tx.uploadedDocument.findFirst({ where: { id: documentId, applicationId } });
  if (!document) throw new PaymentError('The payment document does not belong to this application.', 400);
  return document;
}

export async function processingFeeInvoice(tx: Prisma.TransactionClient, applicationId: string, memberId: string) {
  const application = await tx.application.findFirst({ where: { id: applicationId, memberId }, include: { category: true } });
  if (!application?.category) throw new PaymentError('Application not found.', 404);
  const amount = requiredProcessingFeeAmount(application.category);
  const currency = application.category.currency || 'RWF';
  if (amount <= 0) throw new PaymentError('This application has no processing fee.', 400);
  const scope = { applicationId, memberId, txType: 'Processing_Fee' as const, amount, currency };
  const paid = await tx.financialTransaction.findFirst({ where: { ...scope, status: 'Paid' } });
  if (paid) return paid;
  const eligibility = processingFeeRequiresFailedRetry(application.status);
  if (eligibility === null) throw new PaymentError('Application is not eligible for a processing fee payment.', 409);
  const pending = await tx.financialTransaction.findFirst({ where: { ...scope, status: 'Pending_Verification' } });
  if (pending) throw new PaymentError('A processing fee payment is already awaiting confirmation or verification.', 409,
    pending.providerTransactionId ? pending.id : undefined);
  const failed = await tx.financialTransaction.findFirst({ where: { ...scope, status: 'Failed' }, orderBy: { createdAt: 'desc' } });
  if (eligibility && !failed) throw new PaymentError('No failed processing fee is available to retry.');
  const invoice = failed || await tx.financialTransaction.findFirst({ where: { ...scope, status: 'Unpaid' }, orderBy: { createdAt: 'desc' } });
  return invoice || tx.financialTransaction.create({ data: {
    ...scope, status: 'Unpaid', transactionReference: `PROC-INVOICE-${randomUUID()}`
  } });
}

export async function assertNoUnresolvedCollection(tx: Prisma.TransactionClient, invoice: FinancialTransaction) {
  if (invoice.requiresPaymentReview) throw new PaymentError('This payment needs Secretariat reconciliation before another collection can be started.');
  const pending = await tx.gatewayPaymentAttempt.findFirst({ where: { transactionId: invoice.id, status: { in: ['Pending_Verification', 'Paid'] } } });
  if (pending) throw new PaymentError('Your previous payment is still being confirmed. Check its status before trying again.', 409, invoice.id);
  if (invoice.status === 'Paid' || invoice.clearedAt) throw new PaymentError('This invoice is already paid or awaiting administrative review.');
  if (!['Unpaid', 'Failed'].includes(invoice.status || '')) {
    throw new PaymentError('This invoice already has a payment awaiting verification.', 409, invoice.providerTransactionId ? invoice.id : undefined);
  }
}

export async function reserveGatewayCollection(tx: Prisma.TransactionClient, invoice: FinancialTransaction, cpdDocumentUrl?: string) {
  await assertNoUnresolvedCollection(tx, invoice);
  if (invoice.currency !== 'RWF' || Number(invoice.amount) <= 0) throw new PaymentError('Mobile Money requires a positive RWF invoice. Use bank transfer for other currencies.', 400);
  const providerReference = `RIQS-${randomUUID()}`;
  await tx.gatewayPaymentAttempt.create({ data: {
    transactionId: invoice.id, providerReference, amount: invoice.amount, currency: invoice.currency
  } });
  return tx.financialTransaction.update({ where: { id: invoice.id }, data: {
    providerTransactionId: providerReference, paymentMethod: 'Mobile_Money', status: 'Pending_Verification',
    rejectionReason: null, clearedAt: null, verifiedByEmail: null, receiptUrl: null,
    cpdDocumentUrl: cpdDocumentUrl || null
  } });
}
