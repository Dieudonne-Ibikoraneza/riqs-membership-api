import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { AuthenticatedRequest } from '../middleware/auth';
import { prisma } from '../config/db';
import { TransactionType, TransactionStatus, Prisma, FinancialTransaction } from '@prisma/client';
import { deriveMemberClass, getCertificateCode } from '../utils/membershipUtils';
import { sendMail } from '../config/mailer';
import { nextMembershipId } from './progressionController';
import { finalizeApplicationSubmission } from './applicantController';
import { finalizeStudentApplicationSubmission } from './teacherController';
import * as paymentGateway from '../services/paymentGatewayService';
import { paymentFailureReason, paymentOutcome, PAYMENT_RETRY_GUIDANCE } from '../services/paymentGatewayResult';
import { ensureMemberRenewalInvoice, ensureRenewalInvoice, prepareNextRenewalInvoice, refreshRenewalInvoice } from '../services/renewalBilling';
import { deactivationDate, renewalCycle } from '../services/renewalPolicy';
import { issuePaymentReceipt } from '../services/receiptService';
import { addMembershipYears, membershipPaymentExpiry } from '../services/membershipExpiry';
import { assertInvoiceQuote, assertNoUnresolvedCollection, assertPaymentDocument, PaymentError, processingFeeInvoice, reserveGatewayCollection, withPaymentLock } from '../services/paymentCollection';

// 1. Submit a payment transaction record (manual receipt reference)
export async function submitPayment(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });
  const memberId = req.user.id;
  const { applicationId, transactionId, amount, currency, txType, paymentMethod, transactionReference, receiptUrl, cpdDocumentUrl } = req.body;
  if (!['Processing_Fee', 'First_Year_Fee', 'Annual_Renewal', 'Stamp_Fee'].includes(txType)
    || !['Manual_Payment', 'Bank_Transfer', 'Manual_Cash', 'Card_Payment'].includes(paymentMethod)
    || typeof transactionReference !== 'string' || !transactionReference.trim() || transactionReference.length > 255) {
    return res.status(400).json({ error: 'A valid fee type, manual payment method and payment reference are required.' });
  }
  try {
    const renewal = txType === 'Annual_Renewal' ? await ensureMemberRenewalInvoice(memberId) : null;
    const transaction = await withPaymentLock(memberId, async tx => {
      let invoice: FinancialTransaction | null;
      if (txType === 'Processing_Fee') {
        invoice = await processingFeeInvoice(tx, applicationId, memberId);
        if (invoice.status === 'Paid') throw new PaymentError('The processing fee for this application is already paid.');
      } else {
        const id = transactionId || renewal?.id;
        if (!id) throw new PaymentError('Select the invoice you want to pay.', 400);
        invoice = await tx.financialTransaction.findFirst({ where: { id, memberId, txType } });
        if (!invoice || (renewal && invoice.id !== renewal.id)) throw new PaymentError('The selected invoice is unavailable. Refresh your payments page.', 404);
      }
      if (transactionId && transactionId !== invoice.id) throw new PaymentError('The selected invoice changed. Refresh your payments page.');
      if (applicationId && invoice.applicationId !== applicationId) throw new PaymentError('The invoice does not belong to that application.', 400);
      if (invoice.renewalBaseAmount != null) invoice = await refreshRenewalInvoice(tx, invoice, new Date());
      await assertNoUnresolvedCollection(tx, invoice);
      assertInvoiceQuote(invoice, amount, currency);
      const receipt = await assertPaymentDocument(tx, receiptUrl, invoice.applicationId);
      if (txType === 'Annual_Renewal') await assertPaymentDocument(tx, cpdDocumentUrl, invoice.applicationId);
      const duplicateProof = await tx.financialTransaction.findFirst({
        where: { receiptUrl, id: { not: invoice.id }, status: { in: ['Paid', 'Pending_Verification'] } }
      });
      if (duplicateProof) throw new PaymentError('This proof is already attached to another payment.');
      const duplicateReference = await tx.financialTransaction.findUnique({ where: { transactionReference: transactionReference.trim() } });
      if (duplicateReference && duplicateReference.id !== invoice.id) throw new PaymentError('This payment reference has already been submitted.');
      if (txType === 'First_Year_Fee' && !invoice.categoryActivationAssessmentId) {
        const app = await tx.application.findUnique({ where: { id: invoice.applicationId! } });
        if (!app || app.memberId !== memberId || app.status !== 'Approved') throw new PaymentError('This application is not ready for membership payment.');
        if (['Professional', 'Technologist'].includes(app.pendingUpgradeClass || '')) throw new PaymentError('Please use the APC + Stamp Fee invoice for this upgrade.');
      }
      if (['First_Year_Fee', 'Annual_Renewal'].includes(txType)) {
        const bundled = await tx.financialTransaction.findFirst({ where: {
          memberId, upgradeAssessmentId: { not: null }, membershipYears: { gt: 0 }, status: { in: ['Unpaid', 'Failed', 'Pending_Verification'] }
        } });
        if (bundled) throw new PaymentError('Your outstanding membership year is included in your APC + Stamp Fee invoice.');
      }
      await tx.auditLog.create({ data: {
        memberId, actionByEmail: req.user!.email, actionType: 'PAYMENT_PROOF_SUBMITTED',
        details: JSON.stringify({ transactionId: invoice.id, previousReference: invoice.transactionReference, reference: transactionReference.trim(), receiptUrl, receiptFilePath: receipt.fileUrl })
      } });
      return tx.financialTransaction.update({ where: { id: invoice.id }, data: {
        paymentMethod, transactionReference: transactionReference.trim(), receiptUrl,
        cpdDocumentUrl: cpdDocumentUrl || null, status: 'Pending_Verification', rejectionReason: null,
        providerTransactionId: null, clearedAt: null, verifiedByEmail: null
      } });
    });
    return res.status(201).json({ message: 'Payment submitted for verification.', transaction });
  } catch (error: any) {
    if (error.status) return res.status(error.status).json({ error: error.message, transactionId: error.transactionId });
    if (['P2002', 'P2034'].includes(error.code)) return res.status(409).json({ error: 'The invoice changed. Refresh and try again.' });
    console.error('[Submit Payment] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error submitting payment.' });
  }
}

// 2. Get member's payment history
export async function getPaymentHistory(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });

  try {
    // Imported memberships may not have an invoice yet. Prepare the server quote,
    // including overdue charges, before the member sees their payment options.
    await withPaymentLock(req.user.id, tx => ensureRenewalInvoice(tx, req.user!.id, new Date(), true));
    const transactions = await prisma.financialTransaction.findMany({
      where: { memberId: req.user.id },
      orderBy: [{ activityAt: 'desc' }, { id: 'desc' }]
    });
    return res.status(200).json({ transactions });
  } catch (error: any) {
    console.error('[Get Payment History] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error fetching payment history.' });
  }
}

// 3. Admin: Verify/Clear a payment (Finance Officer action)
export async function verifyPayment(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });
  const { transactionId, action, rejectionReason } = req.body;
  if (!transactionId || !['Paid', 'Failed', 'Refunded'].includes(action)) return res.status(400).json({ error: 'A transaction and valid payment action are required.' });
  if (action !== 'Paid' && (typeof rejectionReason !== 'string' || !rejectionReason.trim())) return res.status(400).json({ error: 'A rejection reason is required.' });
  try {
    const candidate = await prisma.financialTransaction.findUnique({ where: { id: transactionId } });
    if (!candidate) throw new PaymentError('Transaction not found.', 404);
    const result = await withPaymentLock(candidate.memberId, async tx => {
      const invoice = await tx.financialTransaction.findUniqueOrThrow({ where: { id: transactionId }, include: { application: { include: { category: true } } } });
      if (invoice.requiresPaymentReview) throw new PaymentError('This payment requires reconciliation of its provider attempts before manual verification.');
      if (action === 'Paid' && invoice.status === 'Paid') return invoice;
      if (invoice.status !== 'Pending_Verification') throw new PaymentError('This transaction is no longer awaiting verification.');
      const cpdReview = invoice.txType === 'Annual_Renewal' && invoice.clearedAt;
      if (invoice.providerTransactionId && !(cpdReview && action === 'Paid')) throw new PaymentError('Mobile Money payments are confirmed by the provider. Check their status instead.', 400);
      const unresolved = await tx.gatewayPaymentAttempt.findFirst({ where: { transactionId, status: 'Pending_Verification' } });
      if (unresolved) throw new PaymentError('A gateway collection is still unresolved for this invoice.');
      if (action === 'Paid') {
        if (invoice.txType === 'First_Year_Fee' && !invoice.categoryActivationAssessmentId
          && ['Professional', 'Technologist'].includes(invoice.application?.pendingUpgradeClass || '')) {
          throw new PaymentError('Please use the APC + Stamp Fee invoice for this upgrade.');
        }
        if (!cpdReview) await assertPaymentDocument(tx, invoice.receiptUrl, invoice.applicationId);
        if (invoice.txType === 'Annual_Renewal') await assertPaymentDocument(tx, invoice.cpdDocumentUrl, invoice.applicationId);
        if (invoice.txType === 'Processing_Fee') {
          if (!invoice.application?.category) throw new PaymentError('The fee application could not be verified.');
          assertInvoiceQuote(invoice, invoice.application.category.processingFee, invoice.application.category.currency || 'RWF');
          const otherPaid = await tx.financialTransaction.findFirst({ where: {
            id: { not: invoice.id }, applicationId: invoice.applicationId, memberId: invoice.memberId,
            txType: 'Processing_Fee', amount: invoice.amount, currency: invoice.currency, status: 'Paid'
          } });
          if (otherPaid) throw new PaymentError('This processing fee is already settled. Reconcile this additional receipt before clearing it.');
        }
      }
      await tx.auditLog.create({ data: {
        memberId: invoice.memberId, actionByEmail: req.user!.email, actionType: 'PAYMENT_VERIFICATION',
        details: `Transaction ${transactionId} marked as ${action}.`
      } });
      if (action === 'Paid' && invoice.categoryActivationAssessmentId) return settleCategoryActivation(invoice.id, req.user!.email, tx);
      if (action === 'Paid' && invoice.txType === 'Stamp_Fee' && invoice.upgradeAssessmentId) return settleApcUpgradePayment(invoice.id, req.user!.email, tx);
      const updated = await tx.financialTransaction.update({ where: { id: transactionId }, data: {
        status: action, rejectionReason: action === 'Paid' ? null : rejectionReason.trim(),
        verifiedByEmail: req.user!.email, clearedAt: action === 'Paid' ? (invoice.clearedAt || new Date()) : null
      } });
      if (action === 'Paid' && invoice.txType === 'First_Year_Fee') await finalizeFirstYearFeeGatewayClearance(invoice.id, tx);
      if (action === 'Paid' && invoice.txType === 'Annual_Renewal') {
        const member = await tx.member.findUniqueOrThrow({ where: { id: invoice.memberId } });
        const expiry = membershipPaymentExpiry(member.membershipExpiresAt, invoice.membershipCoverageUntil, invoice.application?.approvedAt ?? new Date());
        const reactivate = member.renewalDeactivatedAt && new Date() < deactivationDate(renewalCycle(expiry).dueAt);
        await tx.member.update({ where: { id: member.id }, data: { membershipExpiresAt: expiry, ...(reactivate ? { renewalDeactivatedAt: null } : {}) } });
        if (reactivate) await tx.auditLog.create({ data: {
          memberId: member.id, actionByEmail: req.user!.email, actionType: 'RENEWAL_ACCOUNT_REACTIVATED', details: `Renewal invoice ${invoice.id} cleared; account reactivated.`
        } });
      }
      if (action === 'Failed' && invoice.txType === 'Processing_Fee' && ['Under_Review', 'Pending_Approval'].includes(invoice.application?.status || '')) {
        await tx.application.update({ where: { id: invoice.applicationId! }, data: { status: 'Correction_Required', updatedAt: new Date() } });
        await tx.applicationStatusHistory.create({ data: {
          applicationId: invoice.applicationId!, oldStatus: invoice.application!.status, newStatus: 'Correction_Required',
          changedByEmail: req.user!.email, reviewerNotes: `Your processing fee proof was rejected: ${rejectionReason.trim()}. Upload a valid proof to continue.`
        } });
      }
      return updated;
    });
    if (action === 'Paid') {
      if (['First_Year_Fee', 'Stamp_Fee', 'Annual_Renewal'].includes(result.txType)) await prepareNextRenewalInvoice(result.memberId);
      try { await issuePaymentReceipt(result.id); } catch (error: any) { console.error('[Payment receipt]', error.message); }
    }
    if (candidate.status !== 'Paid') await notifyPaymentOutcome(result, action);
    return res.status(200).json({ message: `Payment ${action.toLowerCase()}.`, transaction: result });
  } catch (error: any) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('[Verify payment]', error.message);
    return res.status(500).json({ error: 'Payment verification failed. Refresh its status before retrying.' });
  }
}

async function notifyPaymentOutcome(invoice: FinancialTransaction, action: string) {
  try {
    const member = await prisma.member.findUniqueOrThrow({ where: { id: invoice.memberId } });
    const app = invoice.applicationId ? await prisma.application.findUnique({ where: { id: invoice.applicationId }, include: { category: true } }) : null;
    if (invoice.txType === 'Processing_Fee' && ['Paid', 'Failed'].includes(action)) {
      await sendMail(member.email, action === 'Paid' ? 'paymentProofCleared' : 'paymentProofFailed', {
        name: member.fullName, amount: Number(invoice.amount).toLocaleString(), currency: invoice.currency,
        categoryName: app?.category.categoryName || '', rejectionReason: invoice.rejectionReason || ''
      });
    } else if (action === 'Paid' && invoice.txType === 'First_Year_Fee' && member.membershipId) {
      await sendMail(member.email, 'membershipActivated', { name: member.fullName, membershipId: member.membershipId, category: app?.category.categoryName || '' });
    }
  } catch (error: any) { console.warn('[Payment notification]', error.message); }
}

// 4. Admin: Get all payments queue (supports filtering by status, payment method, or all)
export async function getPendingPayments(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });

  const { status = 'Pending_Verification', method = 'All', page = '1', limit = '20', search = '', txType = 'All' } = req.query;
  const pageNumber = typeof page === 'string' && /^\d+$/.test(page) ? Number(page) : NaN;
  const take = typeof limit === 'string' && /^\d+$/.test(limit) ? Number(limit) : NaN;
  // Reports also use this endpoint with a large page size.
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || !Number.isSafeInteger(take) || take < 1 || take > 100000 || !Number.isSafeInteger((pageNumber - 1) * take)) {
    return res.status(400).json({ error: 'Page must be a positive integer and limit must be between 1 and 100000.' });
  }
  if (typeof status !== 'string' || !['All', 'all', ...Object.values(TransactionStatus)].includes(status)
    || typeof method !== 'string' || !['All', 'Online', 'Offline'].includes(method)
    || typeof txType !== 'string' || !['All', ...Object.values(TransactionType)].includes(txType)
    || typeof search !== 'string' || search.length > 200) {
    return res.status(400).json({ error: 'Invalid payment filters. Search must be at most 200 characters.' });
  }
  const transactionId = req.query.transactionId;
  if (transactionId !== undefined && (typeof transactionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(transactionId))) {
    return res.status(400).json({ error: 'Invalid transaction ID.' });
  }
  const skip = (pageNumber - 1) * take;
  // Every word must match at least one searchable field, in any order.
  const searchFilters: Prisma.FinancialTransactionWhereInput[] = search.trim().split(/\s+/).filter(Boolean).map(term => ({
    OR: [
      { member: { fullName: { contains: term, mode: 'insensitive' } } },
      { member: { email: { contains: term, mode: 'insensitive' } } },
      { member: { membershipId: { contains: term, mode: 'insensitive' } } },
      { transactionReference: { contains: term, mode: 'insensitive' } },
      { providerTransactionId: { contains: term, mode: 'insensitive' } }
    ]
  }));
  const statusFilter: Prisma.FinancialTransactionWhereInput = (status === 'All' || status === 'all') ? {}
    : status === 'Pending_Verification' ? { OR: [{ status: 'Pending_Verification' }, { requiresPaymentReview: true }] }
      : { status: status as TransactionStatus };
  // Just the two buckets staff actually care about: Online (went through the payment gateway
  // gateway — always tagged Mobile_Money) vs Offline (a manually-uploaded or admin-recorded
  // payment — Manual_Payment, Bank_Transfer, Card_Payment, Manual_Cash; anything that isn't
  // Mobile_Money). A still-Unpaid invoice with no method set yet (null) matches neither.
  const methodFilter: Prisma.FinancialTransactionWhereInput =
    method === 'Online' ? { paymentMethod: 'Mobile_Money' }
    // Explicit AND rather than a single { not: 'Mobile_Money' }: Prisma's `not` on a nullable
    // field treats null as "not equal" too, which would wrongly pull in still-Unpaid,
    // no-method-yet rows under "Offline" as well.
    : method === 'Offline' ? { AND: [{ paymentMethod: { not: 'Mobile_Money' } }, { paymentMethod: { not: null } }] }
    : {};
  // A row with a providerTransactionId went through the live payment gateway gateway. One still
  // awaiting the gateway's own callback/status-poll (clearedAt not yet set) is never actionable
  // by staff and would just be confusing noise here, so it's excluded regardless of which
  // status filter is selected. providerTransactionId (not paymentMethod) is what actually
  // distinguishes a gateway row: the manual receipt-upload flow tags its rows 'Manual_Payment'
  // and never sets providerTransactionId, so those genuinely need to stay in the queue for
  // staff to review.
  //
  // The one exception: an Annual_Renewal row the gateway *has* already confirmed (clearedAt
  // set) deliberately stays Pending_Verification pending an Admin/Admin Assistant's CPD/Annual
  // Report review — see applyGatewayFeeResult — so it must stay visible here, not be swept up
  // by this same exclusion.
  const whereClause: Prisma.FinancialTransactionWhereInput = {
    ...statusFilter,
    ...(transactionId ? { id: transactionId as string } : {}),
    AND: [methodFilter, ...searchFilters],
    ...(txType === 'All' ? {} : { txType: txType as TransactionType }),
    NOT: transactionId ? undefined : {
      requiresPaymentReview: false,
      providerTransactionId: { not: null },
      status: 'Pending_Verification' as TransactionStatus,
      clearedAt: null
    }
  };

  try {
    const [transactions, total] = await Promise.all([
      prisma.financialTransaction.findMany({
        where: whereClause,
        // A new payment can reuse an older invoice. Order by payment activity,
        // not the original invoice date, with a stable tie-breaker across pages.
        orderBy: [{ activityAt: 'desc' }, { id: 'desc' }],
        skip,
        take,
        include: {
          gatewayAttempts: { select: { providerReference: true, amount: true, currency: true, status: true, confirmedAt: true, createdAt: true }, orderBy: { createdAt: 'desc' } },
          member: { select: { fullName: true, email: true, isFellow: true, isHonorary: true, honors: true, membershipClass: true } },
          application: { select: { category: { select: { categoryName: true } } } }
        }
      }),
      prisma.financialTransaction.count({
        where: whereClause
      })
    ]);

    // Flatten nested member relation and fetch document file names
    const formattedTransactions = await Promise.all(transactions.map(async tx => {
      let receiptFileName = null;
      if (tx.receiptUrl) {
        const doc = await prisma.uploadedDocument.findUnique({
          where: { id: tx.receiptUrl },
          select: { fileName: true }
        });
        if (doc) {
          receiptFileName = doc.fileName;
        }
      }
      return {
        ...tx,
        full_name: tx.member.fullName,
        email: tx.member.email,
        isFellow: (tx.member as any).isFellow,
        isHonorary: (tx.member as any).isHonorary,
        honors: (tx.member as any).honors || [],
        category: (tx as any).application?.category?.categoryName || (tx.member as any).membershipClass || "Unknown Category",
        member: undefined,
        receiptFileName
      };
    }));

    return res.status(200).json({
      transactions: formattedTransactions,
      pagination: {
        total,
        page: pageNumber,
        limit: take,
        totalPages: Math.max(1, Math.ceil(total / take))
      }
    });
  } catch (error: any) {
    console.error('[Get Pending Payments] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error fetching payment queue.' });
  }
}

// 5. Member-initiated Mobile Money payment for the application Processing Fee.
// This is the first phase of replacing manual receipt-upload + admin-clearance with
// real gateway payments: the member pays directly, the gateway's callback (or a
// status-poll fallback, in case the callback doesn't arrive) clears the transaction.
// Draft/Correction_Required applications are submitted after clearance; applications
// already in review keep their current stage when a failed fee is retried successfully.
export async function initiateProcessingFeePayment(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });
  const { applicationId, mobilephone } = req.body;
  if (!applicationId || !mobilephone) return res.status(400).json({ error: 'applicationId and mobilephone are required.' });
  try {
    const phone = validCollectionPhone(mobilephone);
    const invoice = await withPaymentLock(req.user.id, async tx => {
      const current = await processingFeeInvoice(tx, applicationId, req.user!.id);
      if (current.status === 'Paid') return current;
      assertInvoiceQuote(current, req.body.expectedAmount, req.body.expectedCurrency);
      return reserveGatewayCollection(tx, current);
    });
    if (invoice.status === 'Paid') return res.status(200).json({ status: 'Paid', transactionId: invoice.id, message: 'Processing fee already paid.' });
    return await sendReservedCollection(res, invoice, phone);
  } catch (error: any) {
    return paymentInitiationError(res, error);
  }
}

export function validCollectionPhone(raw: unknown) {
  if (typeof raw !== 'string') throw new PaymentError('A valid Mobile Money number is required.', 400);
  const phone = paymentGateway.normalizePhoneNumber(raw);
  if (!/^2507[2389]\d{7}$/.test(phone)) throw new PaymentError('Enter a valid MTN or Airtel Mobile Money number.', 400);
  return phone;
}

export function paymentInitiationError(res: Response, error: any) {
  if (error.status) return res.status(error.status).json({ error: error.message, transactionId: error.transactionId });
  if (['P2002', 'P2034'].includes(error.code)) return res.status(409).json({ error: 'The invoice changed. Refresh before retrying.' });
  console.error('[Payment initiation]', error.message);
  return res.status(500).json({ error: 'Unable to prepare the payment. Refresh its status before retrying.' });
}

export async function sendReservedCollection(res: Response, invoice: FinancialTransaction, phone: string) {
  try {
    const member = await prisma.member.findUniqueOrThrow({ where: { id: invoice.memberId } });
    const { data, httpStatus } = await paymentGateway.requestPayment({
      amount: Number(invoice.amount), mobilephone: phone, requesttransactionid: invoice.providerTransactionId!,
      payerCode: member.membershipId || member.id, payerNames: member.fullName, payerEmail: member.email
    });
    if (!data?.success) {
      // Server errors and uncertain responses retain their reservation for status reconciliation.
      if (httpStatus >= 500 || Number(data?.responsecode) >= 500 || httpStatus === 408 || httpStatus === 429) {
        return res.status(409).json({ error: 'The provider has not confirmed the outcome. Check this payment before retrying.', transactionId: invoice.id });
      }
      const failed = await applyGatewayFeeResult(invoice, 'FAILED', data?.message || 'The payment request was rejected.');
      if (failed.status === 'Paid' || failed.clearedAt) return res.status(200).json({ status: 'Paid', transactionId: failed.id });
      return res.status(422).json({ error: failed.rejectionReason, transactionId: failed.id, guidance: PAYMENT_RETRY_GUIDANCE });
    }
    return await respondToGatewayInitiation(res, invoice, data);
  } catch (error: any) {
    console.error('[Reserved collection]', error.message);
    return res.status(409).json({ error: 'Payment confirmation is delayed. Check this payment before trying again.', transactionId: invoice.id });
  }
}

// 6. Member polls this to find out whether their Processing Fee payment has cleared.
// Primarily driven by the payment callback (see receivePaymentCallback),
// but if the callback is delayed this actively re-checks with the gateway transaction status
// as a fallback so the member's UI isn't left hanging.
export async function getProcessingFeePaymentStatus(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });

  const { transactionId } = req.params;

  try {
    let transaction = await prisma.financialTransaction.findFirst({
      where: { id: transactionId, memberId: req.user.id, txType: 'Processing_Fee' }
    });

    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found.' });
    }

    if (transaction.status === 'Pending_Verification' && !transaction.clearedAt && transaction.providerTransactionId) {
      try {
        const { data } = await paymentGateway.getTransactionStatus({ requesttransactionid: transaction.providerTransactionId });
        if (data?.success && data?.status) {
          transaction = await applyGatewayFeeResult(transaction, data.status, data.statusdesc);
        }
      } catch (pollErr: any) {
        console.warn('[Processing Fee Status] Gateway status poll failed:', pollErr.message);
      }
    }

    return res.status(200).json({
      status: transaction.status,
      transactionId: transaction.id,
      applicationId: transaction.applicationId,
      rejectionReason: transaction.rejectionReason,
      awaitingReview: transaction.requiresPaymentReview || undefined,
      guidance: transaction.status === 'Failed' ? PAYMENT_RETRY_GUIDANCE : undefined
    });
  } catch (error: any) {
    console.error('[Processing Fee Status] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error checking payment status.' });
  }
}

// Member-initiated gateway payments cover processing, membership and APC upgrade invoices.
const GATEWAY_ENABLED_TX_TYPES: TransactionType[] = ['Processing_Fee', 'Annual_Renewal', 'First_Year_Fee', 'Stamp_Fee'];

// The full invoice and approved upgrade settle together for both manual verification and
// gateway clearance. A failed activation leaves the operation available for a safe retry.
async function settleApcUpgradePayment(transactionId: string, verifiedByEmail?: string, paymentTx?: Prisma.TransactionClient) {
  const settle = async (tx: Prisma.TransactionClient) => {
    const invoice = await tx.financialTransaction.findUniqueOrThrow({
      where: { id: transactionId },
      include: { member: true, application: { include: { pendingUpgradeCategory: true } } }
    });
    if (invoice.status !== 'Pending_Verification' || invoice.clearedAt) return { invoice, activated: false, settled: false };
    const app = invoice.application;
    if (!invoice.upgradeAssessmentId || !app) throw new Error('The APC assessment for this invoice could not be found.');
    const coveredExpiry = invoice.membershipCoverageUntil && (!invoice.member.membershipExpiresAt || invoice.membershipCoverageUntil > invoice.member.membershipExpiresAt) ? invoice.membershipCoverageUntil : invoice.member.membershipExpiresAt;
    const reactivate = invoice.member.renewalDeactivatedAt && coveredExpiry && new Date() < deactivationDate(renewalCycle(coveredExpiry).dueAt);
    const assessment = await tx.apcAssessment.findUnique({ where: { id: invoice.upgradeAssessmentId } });
    if (!assessment || assessment.applicationId !== app.id || assessment.memberId !== invoice.memberId) throw new Error('APC invoice does not match its assessment.');
    if (!app.pendingUpgradeClass) {
      // Pre-assessment payment permits scheduling, and never promotes the member.
      if (coveredExpiry && (reactivate || !invoice.member.membershipExpiresAt || coveredExpiry > invoice.member.membershipExpiresAt)) {
        await tx.member.update({ where: { id: invoice.memberId }, data: { membershipExpiresAt: coveredExpiry, ...(reactivate ? { renewalDeactivatedAt: null } : {}) } });
      }
      await tx.apcAssessment.update({ where: { id: assessment.id }, data: { stampFeePaid: true, ...(assessment.status === 'Passed' && ['Professional', 'Technologist'].includes(invoice.member.membershipClass || '') ? { licenseIssued: true } : {}) } });
      const paid = await tx.financialTransaction.update({ where: { id: invoice.id }, data: {
        status: 'Paid', clearedAt: new Date(), rejectionReason: null, ...(verifiedByEmail ? { verifiedByEmail } : {})
      } });
      await tx.auditLog.create({ data: { memberId: invoice.memberId, actionByEmail: verifiedByEmail || 'system@riqs.rw', actionType: 'APC_INVOICE_PAID', details: `APC invoice ${invoice.id} cleared. Payment prerequisite satisfied; membership upgrade awaits a passed assessment and council approval.` } });
      return { invoice: paid, activated: false, settled: true };
    }
    if (assessment.status !== 'Passed' || !app.pendingUpgradeCategoryId || !app.pendingUpgradeCertCode) throw new Error('The council-approved upgrade for this invoice could not be found.');
    const membershipId = await nextMembershipId(`RIQS-${new Date().getFullYear()}-${app.pendingUpgradeCertCode}-`, tx);
    await tx.member.update({ where: { id: invoice.memberId }, data: {
      membershipId, membershipClass: app.pendingUpgradeClass,
      membershipExpiresAt: coveredExpiry, ...(reactivate ? { renewalDeactivatedAt: null } : {}),
      updatedAt: new Date()
    } });
    await tx.application.update({ where: { id: app.id }, data: {
      categoryId: app.pendingUpgradeCategoryId,
      pendingUpgradeClass: null, pendingUpgradeCategoryId: null,
      pendingUpgradeCertCode: null, pendingUpgradePromoteToMentor: false
    } });
    await tx.apcAssessment.update({ where: { id: invoice.upgradeAssessmentId }, data: { stampFeePaid: true, licenseIssued: true } });
    await tx.auditLog.create({ data: {
      memberId: invoice.memberId, actionByEmail: verifiedByEmail || 'system@riqs.rw', actionType: 'MEMBERSHIP_UPGRADE_ACTIVATED',
      details: `APC + Stamp Fee invoice ${invoice.id} paid ${verifiedByEmail ? 'after manual proof verification' : 'via Mobile Money'}. Membership upgraded to ${app.pendingUpgradeClass}. New ID: ${membershipId}.`
    } });
    const paid = await tx.financialTransaction.update({ where: { id: invoice.id }, data: { status: 'Paid', clearedAt: new Date(), rejectionReason: null, ...(verifiedByEmail ? { verifiedByEmail } : {}) } });
    return { invoice: paid, activated: true, settled: true, email: invoice.member.email, name: invoice.member.fullName, membershipId, category: app.pendingUpgradeCategory?.categoryName };
  };
  const result = paymentTx ? await settle(paymentTx) : await prisma.$transaction(settle, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  if (paymentTx) return result.invoice;
  if (result.settled) await prepareNextRenewalInvoice(result.invoice.memberId);
  if (result.activated) {
    try {
      await sendMail(result.email!, 'membershipActivated', { name: result.name, membershipId: result.membershipId, category: result.category || '' });
    } catch (error: any) {
      console.warn('[Upgrade Payment] Activation email failed:', error.message);
    }
  }
  if (result.settled) {
    try { await issuePaymentReceipt(result.invoice.id); }
    catch (error: any) { console.error('[Upgrade Payment] Receipt issuance failed:', error.message); }
  }
  return result.invoice;
}

async function settleCategoryActivation(transactionId: string, verifiedByEmail?: string, paymentTx?: Prisma.TransactionClient) {
  const settle = async (tx: Prisma.TransactionClient) => {
    const invoice = await tx.financialTransaction.findUniqueOrThrow({ where: { id: transactionId }, include: { member: true, application: true } });
    if (invoice.status === 'Paid') return { invoice, settled: false };
    if (invoice.status !== 'Pending_Verification' || !invoice.categoryActivationAssessmentId || !invoice.application) throw new Error('Category annual fee is not awaiting verification.');
    const assessment = await tx.apcAssessment.findUnique({ where: { id: invoice.categoryActivationAssessmentId } });
    const apcInvoice = await tx.financialTransaction.findFirst({ where: { upgradeAssessmentId: invoice.categoryActivationAssessmentId, status: 'Paid' } });
    const app = invoice.application;
    if (!assessment || assessment.status !== 'Passed' || assessment.memberId !== invoice.memberId || assessment.applicationId !== app.id || !apcInvoice || !app.pendingUpgradeClass || !app.pendingUpgradeCategoryId || !app.pendingUpgradeCertCode) throw new Error('The passed APC and approved category could not be verified.');
    const membershipId = invoice.member.membershipClass === app.pendingUpgradeClass ? invoice.member.membershipId! : await nextMembershipId(`RIQS-${new Date().getFullYear()}-${app.pendingUpgradeCertCode}-`, tx);
    const nextCategoryYear = addMembershipYears(invoice.member.membershipExpiresAt ?? new Date());
    const categoryCoverage = invoice.membershipCoverageUntil && invoice.membershipCoverageUntil > nextCategoryYear
      ? invoice.membershipCoverageUntil : nextCategoryYear;
    await tx.member.update({ where: { id: invoice.memberId }, data: {
      membershipId, membershipClass: app.pendingUpgradeClass,
      membershipExpiresAt: categoryCoverage, updatedAt: new Date()
    } });
    await tx.application.update({ where: { id: app.id }, data: { categoryId: app.pendingUpgradeCategoryId, pendingUpgradeClass: null, pendingUpgradeCategoryId: null, pendingUpgradeCertCode: null, pendingUpgradePromoteToMentor: false } });
    await tx.apcAssessment.update({ where: { id: assessment.id }, data: { licenseIssued: true } });
    const paid = await tx.financialTransaction.update({ where: { id: invoice.id }, data: { membershipYears: 1, membershipCoverageUntil: categoryCoverage, status: 'Paid', clearedAt: new Date(), rejectionReason: null, ...(verifiedByEmail ? { verifiedByEmail } : {}) } });
    await tx.auditLog.create({ data: { memberId: invoice.memberId, actionByEmail: verifiedByEmail || 'system@riqs.rw', actionType: 'MEMBERSHIP_UPGRADE_ACTIVATED', details: `New category annual fee ${invoice.transactionReference} verified; credentials ${membershipId} activated.` } });
    return { invoice: paid, settled: true };
  };
  const result = paymentTx ? await settle(paymentTx) : await prisma.$transaction(settle, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 });
  if (paymentTx) return result.invoice;
  if (result.settled) await prepareNextRenewalInvoice(result.invoice.memberId);
  if (result.settled) { try { await issuePaymentReceipt(result.invoice.id); } catch (error) { console.error('[Category activation] Receipt delivery failed'); } }
  return result.invoice;
}

// Shared by the callback receiver and the status-poll fallbacks above: applies a final
// gateway status (Success/Failed, as reported by the gateway) to a Pending_Verification
// transaction, and applies whatever side effect that fee type needs once cleared —
// auto-finalizing application submission for Processing_Fee, and activating the pending
// membership/upgrade for First_Year_Fee (mirroring verifyPayment's manual-clearance
// branches, since this gateway path never goes through that admin endpoint).
//
// Annual_Renewal is the one exception: RIQS requires an Admin/Admin Assistant to review the
// member's CPD/Annual Report before a renewal is complete — the same standard the manual
// receipt-upload path already holds every renewal to. A successful gateway payment alone
// only proves the money moved, so it stays in Pending_Verification (with clearedAt set to
// record that the payment itself is confirmed) instead of jumping straight to Paid; the
// membership expiry is only extended once that CPD review happens via verifyPayment.
//
// A non-final status (still pending gateway-side) is a no-op — the row is left untouched.
export async function applyGatewayFeeResult(
  transaction: { id: string; txType: TransactionType; applicationId: string | null; memberId: string; providerTransactionId?: string | null },
  gatewayStatus?: string,
  gatewayStatusDesc?: string
) {
  const outcome = paymentOutcome(gatewayStatus);
  if (outcome === 'pending') return prisma.financialTransaction.findUniqueOrThrow({ where: { id: transaction.id } });
  const result = await withPaymentLock(transaction.memberId, async tx => {
    const invoice = await tx.financialTransaction.findUniqueOrThrow({ where: { id: transaction.id } });
    const reference = transaction.providerTransactionId || invoice.providerTransactionId;
    const attempt = reference ? await tx.gatewayPaymentAttempt.findUnique({ where: { providerReference: reference } }) : null;
    if (!attempt || attempt.transactionId !== invoice.id) throw new Error('The gateway attempt could not be matched to its invoice.');
    if (attempt.status === 'Paid' && ['REVERSED', 'REFUNDED'].includes((gatewayStatus || '').trim().toUpperCase())) {
      // A reversal differs from a delayed failure notice: preserve the original
      // confirmation, but require Finance to reconcile the subsequent movement.
      const details = JSON.stringify({ invoiceId: invoice.id, providerReference: reference, status: gatewayStatus!.trim().toUpperCase() });
      const recorded = await tx.auditLog.findFirst({ where: { memberId: invoice.memberId, actionType: 'GATEWAY_REVERSAL_REVIEW', details } });
      if (!recorded) await tx.auditLog.create({ data: {
        memberId: invoice.memberId, actionByEmail: 'system@riqs.rw', actionType: 'GATEWAY_REVERSAL_REVIEW', details
      } });
      return { invoice: await tx.financialTransaction.update({ where: { id: invoice.id }, data: {
        status: 'Refunded',
        requiresPaymentReview: true,
        rejectionReason: 'The provider reported a reversal or refund after confirming this payment. Finance reconciliation is required.'
      } }), confirmed: false };
    }
    if (attempt.status === 'Paid') return { invoice, confirmed: !invoice.requiresPaymentReview };
    if (outcome === 'failure') {
      if (attempt.status !== 'Failed') {
        await tx.gatewayPaymentAttempt.update({ where: { id: attempt.id }, data: { status: 'Failed', failureReason: gatewayStatusDesc || 'Payment was not completed.' } });
        await tx.auditLog.create({ data: {
          memberId: invoice.memberId, actionByEmail: 'system@riqs.rw', actionType: 'GATEWAY_PAYMENT_FAILED',
          details: JSON.stringify({ invoiceId: invoice.id, providerReference: reference, reason: gatewayStatusDesc || 'Payment was not completed.' })
        } });
      }
      // An older attempt cannot change a later attempt, a manual proof, or a paid invoice.
      if (invoice.status === 'Pending_Verification' && !invoice.clearedAt && invoice.providerTransactionId === reference) {
        return { invoice: await tx.financialTransaction.update({ where: { id: invoice.id }, data: { status: 'Failed', rejectionReason: gatewayStatusDesc || 'Payment was not completed.' } }), confirmed: false };
      }
      return { invoice, confirmed: false };
    }
    const paidAt = new Date();
    await tx.gatewayPaymentAttempt.update({ where: { id: attempt.id }, data: { status: 'Paid', confirmedAt: paidAt, failureReason: null } });
    const alreadyPaid = invoice.status === 'Paid' || Boolean(invoice.clearedAt);
    const pendingManualProof = invoice.status === 'Pending_Verification' && !invoice.providerTransactionId && Boolean(invoice.receiptUrl);
    const matchesInvoice = Number(attempt.amount) === Number(invoice.amount) && attempt.currency === invoice.currency;
    await tx.auditLog.create({ data: {
      memberId: invoice.memberId, actionByEmail: 'system@riqs.rw',
      actionType: alreadyPaid ? 'DUPLICATE_GATEWAY_PAYMENT_REVIEW' : pendingManualProof ? 'GATEWAY_WITH_MANUAL_PROOF_REVIEW' : matchesInvoice ? 'GATEWAY_PAYMENT_CONFIRMED' : 'GATEWAY_AMOUNT_REVIEW',
      details: JSON.stringify({ invoiceId: invoice.id, providerReference: reference, amount: String(attempt.amount), currency: attempt.currency })
    } });
    if (alreadyPaid) {
      return { invoice: await tx.financialTransaction.update({ where: { id: invoice.id }, data: { requiresPaymentReview: true } }), confirmed: false };
    }
    if (pendingManualProof) {
      return { invoice: await tx.financialTransaction.update({ where: { id: invoice.id }, data: {
        status: 'Pending_Verification', clearedAt: paidAt, providerTransactionId: reference, requiresPaymentReview: true,
        rejectionReason: 'The provider confirmed payment after a separate manual proof was submitted. Secretariat reconciliation is required.'
      } }), confirmed: false };
    }
    if (!matchesInvoice) {
      return { invoice: await tx.financialTransaction.update({ where: { id: invoice.id }, data: {
        status: 'Pending_Verification', providerTransactionId: reference, requiresPaymentReview: true,
        rejectionReason: 'Payment received for a different invoice total. Secretariat reconciliation is required.'
      } }), confirmed: false };
    }
    if (invoice.txType === 'Stamp_Fee' || invoice.categoryActivationAssessmentId) {
      // These settlements atomically update their assessment and category activation below.
      const settling = await tx.financialTransaction.update({ where: { id: invoice.id }, data: {
        status: 'Pending_Verification', providerTransactionId: reference, paymentMethod: 'Mobile_Money', rejectionReason: null
      } });
      return { invoice: settling, confirmed: true };
    }
    const updated = await tx.financialTransaction.update({ where: { id: invoice.id }, data: {
      status: invoice.txType === 'Annual_Renewal' ? 'Pending_Verification' : 'Paid',
      clearedAt: paidAt, rejectionReason: null, providerTransactionId: reference, paymentMethod: 'Mobile_Money'
    } });
    if (invoice.txType === 'First_Year_Fee') await finalizeFirstYearFeeGatewayClearance(updated.id, tx);
    return { invoice: updated, confirmed: true, newlySettled: true };
  });
  let updated = result.invoice;
  if (!result.confirmed) return updated;
  if (updated.status === 'Pending_Verification' && !updated.clearedAt) {
    if (updated.txType === 'Stamp_Fee') return settleApcUpgradePayment(updated.id);
    if (updated.categoryActivationAssessmentId) return settleCategoryActivation(updated.id);
  }
  if (updated.txType === 'Processing_Fee' && updated.status === 'Paid' && updated.applicationId) {
    const app = await prisma.application.findUnique({ where: { id: updated.applicationId }, select: { category: { select: { categoryName: true } } } });
    if (app?.category.categoryName.toLowerCase().includes('student')) await finalizeStudentApplicationSubmission(updated.applicationId);
    else await finalizeApplicationSubmission(updated.applicationId);
  }
  if (['First_Year_Fee', 'Stamp_Fee'].includes(updated.txType) && updated.status === 'Paid') await prepareNextRenewalInvoice(updated.memberId);
  if ('newlySettled' in result && result.newlySettled && updated.txType === 'First_Year_Fee') await notifyPaymentOutcome(updated, 'Paid');
  if (updated.status === 'Paid' || updated.clearedAt) {
    try { await issuePaymentReceipt(updated.id); }
    catch (error: any) { console.error('[Payment receipt]', error.message); }
  }
  return updated;
}

// Persist terminal outcomes returned during initiation, just as polling/callbacks do.
async function respondToGatewayInitiation(
  res: Response,
  transaction: FinancialTransaction,
  gatewayResult: { status?: string; statusdesc?: string; message?: string }
) {
  const outcome = paymentOutcome(gatewayResult.status);
  const updated = outcome === 'pending'
    ? await prisma.financialTransaction.findUniqueOrThrow({ where: { id: transaction.id } })
    : await applyGatewayFeeResult(transaction, gatewayResult.status, gatewayResult.statusdesc);

  if (updated.status === 'Failed') {
    return res.status(422).json({
      status: 'Failed',
      transactionId: updated.id,
      error: updated.rejectionReason || 'Payment was not completed.',
      rejectionReason: updated.rejectionReason,
      guidance: PAYMENT_RETRY_GUIDANCE
    });
  }

  return res.status(200).json({
    status: updated.status === 'Paid' ? 'Paid' : 'Pending',
    transactionId: updated.id,
    message: outcome === 'success'
      ? (updated.status === 'Paid' ? 'Payment confirmed.' : 'Payment confirmed. Your renewal is awaiting CPD/Annual Report review.')
      : gatewayResult.message || 'Payment request sent. Approve the prompt on your phone to complete payment.'
  });
}

// Manual verification and gateway confirmation activate the membership inside the same
// transaction that clears the invoice, while holding the member payment lock.
async function finalizeFirstYearFeeGatewayClearance(transactionId: string, tx: Prisma.TransactionClient) {
  const transaction = await tx.financialTransaction.findUnique({
    where: { id: transactionId },
    include: {
      member: true,
      application: { include: { category: true, pendingUpgradeCategory: true } }
    }
  });
  if (!transaction || !transaction.application) return;

  const application = transaction.application;
  const member = transaction.member;

  let generatedMembershipId: string | null = null;
  let generatedMembershipClass: string | null = null;
  if (transaction.txType === 'First_Year_Fee' && application.category && !member.membershipId) {
    const currentYear = new Date().getFullYear();
    const certCode = getCertificateCode(application.category.categoryCode);
    const prefix = `RIQS-${currentYear}-${certCode}-`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))::text AS locked`;
    generatedMembershipId = await nextMembershipId(prefix, tx);
    generatedMembershipClass = deriveMemberClass(application.category.categoryCode);
  }

  const pendingUpgrade = application.pendingUpgradeClass === 'Associate' ? application : null;
  let upgradeMembershipId: string | null = null;
  if (pendingUpgrade && pendingUpgrade.pendingUpgradeCertCode) {
    const currentYear = new Date().getFullYear();
    upgradeMembershipId = await nextMembershipId(`RIQS-${currentYear}-${pendingUpgrade.pendingUpgradeCertCode}-`, tx);
  }

  const ops: any[] = [tx.member.update({ where: { id: member.id }, data: {
    membershipExpiresAt: membershipPaymentExpiry(member.membershipExpiresAt, transaction.membershipCoverageUntil, application.approvedAt ?? transaction.clearedAt ?? new Date())
  } })];
  // A callback from a legacy collection already in flight must retain received funds
  // without silently activating an unpaid APC upgrade or generating a later bill.
  if (['Professional', 'Technologist'].includes(application.pendingUpgradeClass || '')) {
    ops.push(tx.auditLog.create({ data: { memberId: member.id, actionByEmail: 'system@riqs.rw',
      actionType: 'LEGACY_UPGRADE_PAYMENT_RECORDED', details: `Legacy payment ${transaction.id} received. Upgrade awaits reconciliation with its APC invoice; no additional invoice generated.` } }));
  }


  if (generatedMembershipId && generatedMembershipClass) {
    ops.push(tx.member.update({
      where: { id: member.id },
      data: {
        membershipId: generatedMembershipId,
        membershipClass: generatedMembershipClass as any,
        // Being Technologist/Professional no longer grants the Mentor role automatically —
        // members now either apply (mentorApplicationController.requestMentorStatus) or an
        // Admin/Approver promotes them directly from their profile.
        updatedAt: new Date()
      }
    }));
  }

  if (upgradeMembershipId && pendingUpgrade) {
    ops.push(
      tx.member.update({
        where: { id: member.id },
        data: {
          membershipId: upgradeMembershipId,
          membershipClass: pendingUpgrade.pendingUpgradeClass as any,
          updatedAt: new Date()
        }
      }),
      tx.application.update({
        where: { id: pendingUpgrade.id },
        data: {
          categoryId: pendingUpgrade.pendingUpgradeCategoryId!,
          pendingUpgradeClass: null,
          pendingUpgradeCategoryId: null,
          pendingUpgradeCertCode: null,
          pendingUpgradePromoteToMentor: false
        }
      }),
      tx.auditLog.create({
        data: {
          memberId: member.id,
          actionByEmail: member.email,
          actionType: 'MEMBERSHIP_UPGRADE_ACTIVATED',
          details: `Upgrade invoice cleared via Mobile Money gateway. Membership upgraded to ${pendingUpgrade.pendingUpgradeClass}. New ID: ${upgradeMembershipId}.`
        }
      })
    );

  }

  for (const operation of ops) await operation;
}

// Called by receivePaymentCallback once the gateway reports the final
// outcome of a member-initiated gateway payment (Processing_Fee, Annual_Renewal, or
// First_Year_Fee). Looks the transaction up by the requesttransactionid we generated when
// initiating it — returns null if no such payment was ever initiated through this flow.
export async function resolveProcessingFeePaymentByProviderId(
  requesttransactionid: string,
  gatewayStatus?: string,
  gatewayStatusDesc?: string
) {
  const attempt = await prisma.gatewayPaymentAttempt.findUnique({
    where: { providerReference: requesttransactionid }, include: { transaction: true }
  });
  if (!attempt || !GATEWAY_ENABLED_TX_TYPES.includes(attempt.transaction.txType)) return null;
  const isReversal = ['REVERSED', 'REFUNDED'].includes((gatewayStatus || '').trim().toUpperCase());
  if (attempt.status === 'Paid' && (attempt.transaction.status === 'Paid' || attempt.transaction.clearedAt)
    && attempt.transaction.txType !== 'Processing_Fee' && !isReversal) return attempt.transaction;
  return applyGatewayFeeResult({ ...attempt.transaction, providerTransactionId: requesttransactionid }, gatewayStatus, gatewayStatusDesc);
}

// Maintenance recovers confirmations when both the member's browser and webhooks are absent.
export async function reconcilePendingGatewayPayments() {
  const attempts = await prisma.gatewayPaymentAttempt.findMany({
    where: { status: 'Pending_Verification' },
    orderBy: [{ lastCheckedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
    take: 100
  });
  for (const attempt of attempts) {
    try {
      await prisma.gatewayPaymentAttempt.update({ where: { id: attempt.id }, data: { lastCheckedAt: new Date() } });
      const { data } = await paymentGateway.getTransactionStatus({ requesttransactionid: attempt.providerReference });
      if (data?.success && data.status) await resolveProcessingFeePaymentByProviderId(attempt.providerReference, data.status, data.statusdesc);
    } catch (error: any) { console.warn('[Gateway reconciliation]', attempt.providerReference, error.message); }
  }
}

// 7. Member-initiated Annual Renewal payment via the same Mobile Money gateway used for the
// Processing Fee in the application flow — mirrors initiateProcessingFeePayment above, but
// this fee is tied to the member directly (renewals happen well after the application is
// submitted/approved) rather than gated behind an in-progress Draft application.
export async function initiateAnnualRenewalPayment(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });
  try {
    const phone = validCollectionPhone(req.body.mobilephone);
    const renewal = await ensureMemberRenewalInvoice(req.user.id);
    const invoice = await withPaymentLock(req.user.id, async tx => {
      const current = await tx.financialTransaction.findUniqueOrThrow({ where: { id: renewal.id } });
      if (req.body.transactionId && req.body.transactionId !== current.id) throw new PaymentError('Select the current renewal invoice.');
      await assertPaymentDocument(tx, req.body.cpdDocumentUrl, current.applicationId);
      assertInvoiceQuote(current, req.body.expectedAmount, req.body.expectedCurrency);
      const bundled = await tx.financialTransaction.findFirst({ where: {
        memberId: req.user!.id, upgradeAssessmentId: { not: null }, membershipYears: { gt: 0 }, status: { in: ['Unpaid', 'Failed', 'Pending_Verification'] }
      } });
      if (bundled) throw new PaymentError('Your outstanding membership year is included in your APC + Stamp Fee invoice.');
      return reserveGatewayCollection(tx, current, req.body.cpdDocumentUrl);
    });
    return await sendReservedCollection(res, invoice, phone);
  } catch (error: any) { return paymentInitiationError(res, error); }
}

// 8. Member polls this to find out whether their Annual Renewal payment has cleared —
// mirrors getProcessingFeePaymentStatus above.
export async function getAnnualRenewalPaymentStatus(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });

  const { transactionId } = req.params;

  try {
    let transaction = await prisma.financialTransaction.findFirst({
      where: { id: transactionId, memberId: req.user.id, txType: 'Annual_Renewal' }
    });

    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found.' });
    }

    // Once clearedAt is set the gateway has already confirmed this payment (see
    // applyGatewayFeeResult) — status deliberately stays Pending_Verification pending CPD
    // review, so there's nothing further to poll the gateway for.
    if (transaction.status === 'Pending_Verification' && transaction.providerTransactionId && !transaction.clearedAt) {
      try {
        const { data } = await paymentGateway.getTransactionStatus({ requesttransactionid: transaction.providerTransactionId });
        if (data?.success && data?.status) {
          transaction = await applyGatewayFeeResult(transaction, data.status, data.statusdesc);
        }
      } catch (pollErr: any) {
        console.warn('[Annual Renewal Status] Gateway status poll failed:', pollErr.message);
      }
    }

    return res.status(200).json({
      status: transaction.status,
      transactionId: transaction.id,
      rejectionReason: transaction.rejectionReason,
      guidance: transaction.status === 'Failed' ? PAYMENT_RETRY_GUIDANCE : undefined,
      // The payment cleared through the gateway but this fee type always still needs an
      // Admin/Admin Assistant to confirm the member's CPD/Annual Report before the renewal
      // is complete — see applyGatewayFeeResult.
      awaitingReview: transaction.requiresPaymentReview || (transaction.status === 'Pending_Verification' && Boolean(transaction.clearedAt))
    });
  } catch (error: any) {
    console.error('[Annual Renewal Status] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error checking payment status.' });
  }
}

// 9. Member-initiated First Year Fee payment via the same Mobile Money gateway — covers
// both a brand-new membership's first-year fee and a mentorship/APC upgrade's pending-upgrade
// fee (see progressionController.ts: gradeApc / awardAssociate, which create the Unpaid
// placeholder row this reuses). Mirrors initiateProcessingFeePayment/initiateAnnualRenewalPayment,
// but reuses the existing Unpaid/Failed row in place (rather than creating a separate
// Mobile_Money row alongside it) so the manual-upload path and this gateway path never leave two competing
// rows for the same fee.
export async function initiateFirstYearFeePayment(req: AuthenticatedRequest, res: Response) {
  return initiateOutstandingFeePayment(req, res, 'First_Year_Fee');
}
export async function initiateUpgradeFeePayment(req: AuthenticatedRequest, res: Response) {
  return initiateOutstandingFeePayment(req, res, 'Stamp_Fee');
}
async function initiateOutstandingFeePayment(req: AuthenticatedRequest, res: Response, txType: 'First_Year_Fee' | 'Stamp_Fee') {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });
  try {
    const phone = validCollectionPhone(req.body.mobilephone);
    if (!req.body.transactionId) throw new PaymentError('Select the invoice you want to pay.', 400);
    const invoice = await withPaymentLock(req.user.id, async tx => {
      let current = await tx.financialTransaction.findFirst({ where: { id: req.body.transactionId, memberId: req.user!.id, txType } });
      if (!current) throw new PaymentError('The selected invoice is unavailable.', 404);
      if (current.renewalBaseAmount != null) current = await refreshRenewalInvoice(tx, current, new Date());
      assertInvoiceQuote(current, req.body.expectedAmount, req.body.expectedCurrency);
      if (txType === 'Stamp_Fee' && !current.upgradeAssessmentId) throw new PaymentError('An assessment-linked APC invoice is required.', 400);
      if (txType === 'First_Year_Fee') {
        const app = current.applicationId ? await tx.application.findUnique({ where: { id: current.applicationId } }) : null;
        if (!app || app.memberId !== req.user!.id || app.status !== 'Approved') throw new PaymentError('This application is not ready for membership payment.');
        if (!current.categoryActivationAssessmentId && ['Professional', 'Technologist'].includes(app.pendingUpgradeClass || '')) {
          throw new PaymentError('Please use the APC + Stamp Fee invoice for this upgrade.');
        }
        const bundled = await tx.financialTransaction.findFirst({ where: {
          memberId: req.user!.id, upgradeAssessmentId: { not: null }, membershipYears: { gt: 0 }, status: { in: ['Unpaid', 'Failed', 'Pending_Verification'] }
        } });
        if (bundled) throw new PaymentError('Your outstanding membership year is included in your APC + Stamp Fee invoice.');
      }
      return reserveGatewayCollection(tx, current);
    });
    return await sendReservedCollection(res, invoice, phone);
  } catch (error: any) { return paymentInitiationError(res, error); }
}

// 10. Member polls this to find out whether their First Year Fee payment has cleared —
// mirrors getProcessingFeePaymentStatus/getAnnualRenewalPaymentStatus above.
export async function getFirstYearFeePaymentStatus(req: AuthenticatedRequest, res: Response) {
  return getOutstandingFeePaymentStatus(req, res, 'First_Year_Fee');
}
export async function getUpgradeFeePaymentStatus(req: AuthenticatedRequest, res: Response) {
  return getOutstandingFeePaymentStatus(req, res, 'Stamp_Fee');
}
async function getOutstandingFeePaymentStatus(req: AuthenticatedRequest, res: Response, txType: 'First_Year_Fee' | 'Stamp_Fee') {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });

  const { transactionId } = req.params;

  try {
    let transaction = await prisma.financialTransaction.findFirst({
      where: { id: transactionId, memberId: req.user.id, txType }
    });

    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found.' });
    }

    if (transaction.status === 'Pending_Verification' && !transaction.clearedAt && transaction.providerTransactionId) {
      try {
        const { data } = await paymentGateway.getTransactionStatus({ requesttransactionid: transaction.providerTransactionId });
        if (data?.success && data?.status) {
          transaction = await applyGatewayFeeResult(transaction, data.status, data.statusdesc);
        }
      } catch (pollErr: any) {
        console.warn('[First Year Fee Status] Gateway status poll failed:', pollErr.message);
      }
    }

    return res.status(200).json({
      status: transaction.status,
      transactionId: transaction.id,
      rejectionReason: transaction.rejectionReason,
      awaitingReview: transaction.requiresPaymentReview || undefined,
      guidance: transaction.status === 'Failed' ? PAYMENT_RETRY_GUIDANCE : undefined
    });
  } catch (error: any) {
    console.error('[First Year Fee Status] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error checking payment status.' });
  }
}

// ── Gateway admin / webhook handlers (provider-agnostic surface) ─────────────

export async function getBalance(req: AuthenticatedRequest, res: Response) {
  try {
    const { httpStatus, data } = await paymentGateway.getBalance();
    return res.status(data?.success === true ? 200 : httpStatus >= 400 ? httpStatus : 502).json(data);
  } catch (err: any) {
    console.error('[Payment Gateway Auth] Error:', err.message || err);
    return res.status(500).json({ error: 'Payment gateway unreachable or returned an unexpected error.' });
  }
}

export async function getTransactionStatus(req: AuthenticatedRequest, res: Response) {
  const { requesttransactionid, transactionid } = req.body;

  if (!requesttransactionid) {
    return res.status(400).json({ error: 'requesttransactionid is required.' });
  }

  try {
    const { httpStatus, data } = await paymentGateway.getTransactionStatus({ requesttransactionid, transactionid });

    if (data?.success === true) {
      return res.status(200).json(data);
    }

    return res.status(httpStatus >= 400 ? httpStatus : 502).json(data);
  } catch (err: any) {
    console.error('[Payment Gateway Validate] Error:', err.message || err);
    return res.status(500).json({ error: 'Payment gateway unreachable or returned an unexpected error.' });
  }
}

export async function requestGatewayPayment(req: AuthenticatedRequest, res: Response) {
  if (!req.user || !['admin', 'admin_assistant', 'finance'].includes(req.user.role.toLowerCase())) {
    return res.status(403).json({ error: 'A finance staff account is required.' });
  }
  try {
    const phone = validCollectionPhone(req.body.mobilephone);
    if (!req.body.transactionId) throw new PaymentError('Select an invoice before requesting a collection.', 400);
    const candidate = await prisma.financialTransaction.findUnique({ where: { id: req.body.transactionId } });
    if (!candidate || !GATEWAY_ENABLED_TX_TYPES.includes(candidate.txType)) throw new PaymentError('The invoice could not be found.', 404);
    const invoice = await withPaymentLock(candidate.memberId, async tx => {
      let current = await tx.financialTransaction.findUniqueOrThrow({ where: { id: candidate.id } });
      if (current.txType === 'Processing_Fee') {
        const processing = await processingFeeInvoice(tx, current.applicationId!, current.memberId);
        if (processing.status === 'Paid') throw new PaymentError('This processing fee is already paid.');
        if (processing.id !== current.id) throw new PaymentError('Select the current processing-fee invoice.');
      }
      if (current.renewalBaseAmount != null) current = await refreshRenewalInvoice(tx, current, new Date());
      assertInvoiceQuote(current, req.body.expectedAmount, req.body.expectedCurrency);
      if (current.txType === 'Annual_Renewal') await assertPaymentDocument(tx, req.body.cpdDocumentUrl, current.applicationId);
      if (current.txType === 'First_Year_Fee') {
        const app = current.applicationId ? await tx.application.findUnique({ where: { id: current.applicationId } }) : null;
        if (!app || app.memberId !== current.memberId || app.status !== 'Approved') throw new PaymentError('This application is not ready for membership payment.');
        if (!current.categoryActivationAssessmentId && ['Professional', 'Technologist'].includes(app.pendingUpgradeClass || '')) throw new PaymentError('Please use the APC + Stamp Fee invoice for this upgrade.');
      }
      if (['First_Year_Fee', 'Annual_Renewal'].includes(current.txType)) {
        const bundled = await tx.financialTransaction.findFirst({ where: {
          memberId: current.memberId, upgradeAssessmentId: { not: null }, membershipYears: { gt: 0 }, status: { in: ['Unpaid', 'Failed', 'Pending_Verification'] }
        } });
        if (bundled) throw new PaymentError('This membership year is included in the APC + Stamp Fee invoice.');
      }
      if (current.txType === 'Stamp_Fee' && !current.upgradeAssessmentId) throw new PaymentError('An assessment-linked APC invoice is required.', 400);
      await tx.auditLog.create({ data: { memberId: current.memberId, actionByEmail: req.user!.email, actionType: 'STAFF_COLLECTION_REQUESTED', details: JSON.stringify({ invoiceId: current.id }) } });
      return reserveGatewayCollection(tx, current, req.body.cpdDocumentUrl);
    });
    return await sendReservedCollection(res, invoice, phone);
  } catch (error: any) { return paymentInitiationError(res, error); }
}

/** UrubutoPay calls this endpoint before delivering authenticated callbacks. */
export function authenticateUrubutoWebhook(req: Request, res: Response) {
  const { user_name: username, password } = req.body || {};
  const valid = Boolean(username && password)
    && paymentGateway.timingSafeEqualText(String(username), paymentGateway.webhookUsername())
    && paymentGateway.timingSafeEqualText(String(password), paymentGateway.webhookPassword());

  if (!valid) {
    return res.status(401).json({
      timestamp: new Date().toISOString().slice(0, 19).replace('T', ' '),
      message: 'Invalid credentials',
      status: 401
    });
  }

  const token = jwt.sign(
    { sub: 'riqs-urubutopay-webhook', aud: 'urubutopay' },
    paymentGateway.webhookJwtSecret(),
    { expiresIn: '24h' }
  );

  return res.status(200).json({
    timestamp: new Date().toISOString().slice(0, 19).replace('T', ' '),
    message: 'Auth successful',
    status: 200,
    data: { token: `Bearer ${token}` }
  });
}

function urubutoTimestamp() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

/** Optional payer/bill validation webhook documented by UrubutoPay. */
export async function validateUrubutoPayer(req: Request, res: Response) {
  if (!verifyUrubutoWebhookAuthorization(req)) {
    return res.status(401).json({ status: 401, message: 'Unauthorized', timestamp: urubutoTimestamp() });
  }

  const { merchant_code: merchantCode, payer_code: payerCode } = req.body || {};
  if (!merchantCode || !payerCode) {
    return res.status(400).json({
      status: 400,
      message: 'merchant_code and payer_code are required',
      timestamp: urubutoTimestamp()
    });
  }

  if (process.env.URUBUTOPAY_MERCHANT_CODE && merchantCode !== process.env.URUBUTOPAY_MERCHANT_CODE) {
    return res.status(401).json({ status: 401, message: 'Unauthorized merchant', timestamp: urubutoTimestamp() });
  }

  try {
    const member = await prisma.member.findFirst({
      where: {
        OR: [
          { membershipId: String(payerCode) },
          ...(String(payerCode).match(/^[0-9a-f-]{36}$/i) ? [{ id: String(payerCode) }] : [])
        ]
      },
      select: { id: true, membershipId: true, fullName: true }
    });

    if (!member) {
      return res.status(404).json({
        status: 404,
        message: 'No data found for the given payer code.',
        timestamp: urubutoTimestamp()
      });
    }

    return res.status(200).json({
      status: 200,
      message: 'validated successfully',
      timestamp: urubutoTimestamp(),
      data: {
        merchant_code: merchantCode,
        payer_code: member.membershipId || member.id,
        payer_names: member.fullName,
        currency: 'RWF',
        payer_must_pay_total_amount: 'NO',
        comment: 'RIQS member account'
      }
    });
  } catch (err: any) {
    console.error('[UrubutoPay Payer Validation] Error:', err.message);
    return res.status(502).json({ status: 502, message: 'Internal Server error', timestamp: urubutoTimestamp() });
  }
}

function verifyUrubutoWebhookAuthorization(req: Request) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return false;
  try {
    jwt.verify(header.slice(7), paymentGateway.webhookJwtSecret(), { audience: 'urubutopay', algorithms: ['HS256'] });
    return true;
  } catch {
    return false;
  }
}

// Public webhook — UrubutoPay reports the final status of a pending collection.
export async function receivePaymentCallback(req: Request, res: Response) {
  if (!verifyUrubutoWebhookAuthorization(req)) {
    return res.status(401).json({ status: 401, message: 'Unauthorized' });
  }

  const payload = req.body?.jsonpayload || req.body || {};
  const transactionId = payload.transaction_id;
  const transactionStatus = payload.transaction_status;
  const callbackType = payload.callback_type;

  const supportedCallbackTypes = new Set([
    'PAYMENT',
    'RECURRING',
    'INVOICE',
    'BULK_DISBURSEMENT_DEBIT',
    'BULK_DISBURSEMENT_PAYMENT'
  ]);
  if (!callbackType || !supportedCallbackTypes.has(callbackType)) {
    return res.status(400).json({ status: 400, message: 'Unsupported callback_type.' });
  }

  if (callbackType === 'PAYMENT' && (typeof transactionId !== 'string' || !transactionId.trim() || typeof transactionStatus !== 'string' || !transactionStatus.trim())) {
    return res.status(400).json({ status: 400, message: 'PAYMENT callback transaction_id and transaction_status are required.' });
  }

  if (payload.merchant_code && process.env.URUBUTOPAY_MERCHANT_CODE
      && payload.merchant_code !== process.env.URUBUTOPAY_MERCHANT_CODE) {
    return res.status(401).json({ status: 401, message: 'Unauthorized merchant' });
  }

  try {
    if (callbackType === 'PAYMENT') {
      // resolveProcessingFeePaymentByProviderId is idempotent: once a transaction is
      // final it returns it without re-running membership/application side effects.
      const matched = await resolveProcessingFeePaymentByProviderId(transactionId, transactionStatus, paymentFailureReason({ data: payload }));
      if (!matched) return res.status(404).json({ status: 404, message: 'Payment reference not found. Retry this callback after reconciliation.' });
    }
  } catch (err: any) {
    console.error('[UrubutoPay Callback] Failed to reconcile transaction:', err.message);
    return res.status(500).json({ status: 500, message: 'Callback processing failed' });
  }

  return res.status(200).json({
    timestamp: urubutoTimestamp(),
    status: 200,
    message: 'Callback received successfully'
  });
}
