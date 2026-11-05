import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { AuthenticatedRequest } from '../middleware/auth';
import { prisma } from '../config/db';
import { TransactionType, PaymentMethod, TransactionStatus, Prisma, FinancialTransaction } from '@prisma/client';
import { deriveMemberClass, getCertificateCode } from '../utils/membershipUtils';
import { sendMail } from '../config/mailer';
import { nextMembershipId } from './progressionController';
import { finalizeApplicationSubmission } from './applicantController';
import { finalizeStudentApplicationSubmission } from './teacherController';
import * as paymentGateway from '../services/paymentGatewayService';
import { paymentFailureReason, paymentOutcome, PAYMENT_RETRY_GUIDANCE } from '../services/paymentGatewayResult';
import { processingFeeRequiresFailedRetry } from '../services/processingFeeEligibility';
import { ensureMemberRenewalInvoice, prepareNextRenewalInvoice, refreshRenewalInvoice } from '../services/renewalBilling';
import { deactivationDate, renewalCycle } from '../services/renewalPolicy';
import { issuePaymentReceipt } from '../services/receiptService';
import { addMembershipYears, membershipPaymentExpiry } from '../services/membershipExpiry';

// 1. Submit a payment transaction record (manual receipt reference)
export async function submitPayment(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });

  const {
    applicationId, amount, currency, txType, transactionId,
    paymentMethod, transactionReference, receiptUrl, cpdDocumentUrl
  } = req.body;

  if (!amount || !currency || !txType || !paymentMethod || !transactionReference) {
    return res.status(400).json({ error: 'Missing required payment fields: amount, currency, txType, paymentMethod, transactionReference.' });
  }

  try {
    if (['First_Year_Fee', 'Annual_Renewal'].includes(txType)) {
      const bundledUpgrade = await prisma.financialTransaction.findFirst({ where: {
        memberId: req.user.id, upgradeAssessmentId: { not: null }, membershipYears: { gt: 0 },
        status: { in: ['Unpaid', 'Failed', 'Pending_Verification'] }
      } });
      if (bundledUpgrade) return res.status(409).json({ error: 'Your outstanding membership year is included in your APC + Stamp Fee invoice. Please pay that invoice.' });
    }
    // Check for duplicate transaction reference (fraud prevention)
    const dupCheck = await prisma.financialTransaction.findUnique({
      where: { transactionReference }
    });
    
    if (dupCheck) {
      return res.status(409).json({ error: 'Duplicate transaction reference. This reference code has already been submitted.' });
    }

    const renewalInvoice = txType === 'Annual_Renewal' ? await ensureMemberRenewalInvoice(req.user.id) : null;
    if (renewalInvoice && !['Unpaid', 'Failed'].includes(renewalInvoice.status || '')) return res.status(409).json({ error: 'This renewal invoice is already paid or awaiting verification.' });
    if (renewalInvoice && transactionId && transactionId !== renewalInvoice.id) return res.status(409).json({ error: 'Please refresh and pay the current renewal invoice.' });
    let existingTx = renewalInvoice || await prisma.financialTransaction.findFirst({
      where: {
        ...(transactionId ? { id: transactionId } : {}),
        memberId: req.user.id,
        applicationId: applicationId || null,
        txType: txType as TransactionType,
        status: { in: ['Unpaid', 'Failed'] }
      }
    });

    if ((txType === 'Stamp_Fee' || transactionId) && !existingTx) {
      return res.status(400).json({ error: 'No outstanding invoice found.' });
    }
    if (existingTx?.upgradeAssessmentId && existingTx.renewalBaseAmount != null) existingTx = await prisma.$transaction(tx => refreshRenewalInvoice(tx, existingTx!, new Date()), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (existingTx && (existingTx.categoryActivationAssessmentId || existingTx.upgradeAssessmentId || renewalInvoice) && (Number(amount) !== Number(existingTx.amount) || currency !== existingTx.currency)) {
      return res.status(400).json({ error: 'The amount and currency must match your invoice, including any late renewal fee. Refresh your payment page for the current amount.' });
    }
    if (txType === 'First_Year_Fee' && !existingTx?.categoryActivationAssessmentId && existingTx?.applicationId) {
      const pending = await prisma.application.findUnique({ where: { id: existingTx.applicationId } });
      if (['Professional', 'Technologist'].includes(pending?.pendingUpgradeClass || '')) return res.status(409).json({ error: 'This older upgrade invoice needs review by the Secretariat. Please use the APC + Stamp Fee invoice.', code: 'LEGACY_UPGRADE_INVOICE' });
    }
    let transaction;
    if (existingTx) {
      const submission = {
          amount,
          currency,
          paymentMethod: paymentMethod as PaymentMethod,
          transactionReference,
          receiptUrl: receiptUrl || null,
          cpdDocumentUrl: cpdDocumentUrl || null,
          status: 'Pending_Verification',
          rejectionReason: null, // clear previous reason
          // If this row was previously used for a (failed) gateway attempt — e.g. the member
          // tried Mobile Money first, it failed, and they fell back to manual upload — it would
          // still carry that attempt's providerTransactionId. verifyPayment refuses to manually
          // clear any row with one set (that's precisely what stops staff from rubber-stamping
          // an unpaid gateway transaction), which would otherwise permanently lock staff out of
          // reviewing this now-manual submission. A manual submission never goes through the
          // gateway, so it must never carry one.
          providerTransactionId: null
      };
      if (renewalInvoice) {
        const claimed = await prisma.financialTransaction.updateMany({ where: { id: existingTx.id, amount: existingTx.amount, status: { in: ['Unpaid', 'Failed'] } }, data: submission as Prisma.FinancialTransactionUpdateManyMutationInput });
        if (!claimed.count) return res.status(409).json({ error: 'The renewal invoice changed. Refresh and submit the current total.' });
        transaction = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: existingTx.id } });
      } else {
        transaction = await prisma.financialTransaction.update({ where: { id: existingTx.id }, data: submission as Prisma.FinancialTransactionUpdateInput });
      }
    } else {
      transaction = await prisma.financialTransaction.create({
        data: {
          memberId: req.user.id,
          applicationId: applicationId || null,
          amount,
          currency,
          txType: txType as TransactionType,
          paymentMethod: paymentMethod as PaymentMethod,
          transactionReference,
          receiptUrl: receiptUrl || null,
          cpdDocumentUrl: cpdDocumentUrl || null,
          status: 'Pending_Verification'
        }
      });
    }

    return res.status(201).json({ message: 'Payment submitted for verification.', transaction });
  } catch (error: any) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    if (['P2002', 'P2034'].includes(error.code)) return res.status(409).json({ error: 'The invoice changed. Refresh and try again.' });
    console.error('[Submit Payment] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error submitting payment.' });
  }
}

// 2. Get member's payment history
export async function getPaymentHistory(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });

  try {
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
  // action: 'Paid' | 'Failed' | 'Refunded'

  if (!transactionId || !action) {
    return res.status(400).json({ error: 'Missing transactionId or action.' });
  }

  const validActions = ['Paid', 'Failed', 'Refunded'];
  if (!validActions.includes(action)) {
    return res.status(400).json({ error: `Invalid action. Must be one of: ${validActions.join(', ')}` });
  }

  if ((action === 'Failed' || action === 'Refunded') && !rejectionReason) {
    return res.status(400).json({ error: 'Rejection reason is mandatory when failing or refunding a payment.' });
  }

  try {
    const existingTransaction = await prisma.financialTransaction.findUnique({
      where: { id: transactionId },
      include: {
        member: true,
        application: { include: { category: true, pendingUpgradeCategory: true } }
      }
    });

    if (!existingTransaction || existingTransaction.status !== 'Pending_Verification') {
      return res.status(400).json({ error: 'Transaction not found or already verified.' });
    }

    // A transaction with a providerTransactionId was initiated through the live payment gateway
    // gateway (see paymentController.initiateProcessingFeePayment) and its payment veracity is
    // only ever resolved by the gateway itself (its callback, or the status-poll fallback) —
    // never by staff. paymentMethod alone can't be used for this check: the manual
    // receipt-upload flow tags its rows 'Manual_Payment' (never through our gateway, whatever
    // rail the member actually used). Manually flipping a still-unresolved gateway row to Paid would let
    // it be marked paid without money ever actually moving, which is exactly the fraud risk
    // this restriction exists to prevent.
    //
    // The one carve-out: an Annual_Renewal row the gateway already confirmed (clearedAt is
    // set — see applyGatewayFeeResult) is deliberately held in Pending_Verification pending an
    // Admin/Admin Assistant's CPD/Annual Report review, not because the payment is in doubt.
    // Staff confirming 'Paid' there is signing off on CPD compliance, not re-verifying money
    // that's already cleared — so it's exempt from the block. Failed/Refunded stay blocked
    // unconditionally for any gateway row: reversing a confirmed gateway payment is a real
    // refund action, out of scope for this endpoint.
    const isClearedAnnualRenewalAwaitingCpdReview =
      existingTransaction.txType === 'Annual_Renewal' && existingTransaction.clearedAt !== null;
    if (existingTransaction.providerTransactionId && !(action === 'Paid' && isClearedAnnualRenewalAwaitingCpdReview)) {
      return res.status(400).json({ error: 'Mobile Money payments are verified automatically by the payment gateway and cannot be manually cleared.' });
    }

    if (action === 'Paid' && existingTransaction.categoryActivationAssessmentId) {
      const transaction = await settleCategoryActivation(transactionId, req.user.email);
      return res.status(200).json({ message: 'New category annual fee verified. Membership credentials activated.', transaction });
    }
    const isFirstYearFee = existingTransaction.txType === 'First_Year_Fee';
    const isApcUpgradeFee = existingTransaction.txType === 'Stamp_Fee' && !!existingTransaction.upgradeAssessmentId;
    if (action === 'Paid' && isApcUpgradeFee) {
      const transaction = await settleApcUpgradePayment(transactionId, req.user.email);
      return res.status(200).json({ message: 'APC invoice payment verified. Assessment scheduling is available once all required fees are cleared; the upgrade requires council approval.', transaction });
    }
    let generatedMembershipId: string | null = null;
    let generatedMembershipClass: string | null = null;

    if (action === 'Paid' && isFirstYearFee && existingTransaction.application?.category && !existingTransaction.member.membershipId) {
      const currentYear = new Date().getFullYear();
      const certCode = getCertificateCode(existingTransaction.application.category.categoryCode);
      const prefix = `RIQS-${currentYear}-${certCode}-`;
      const lastMember = await prisma.member.findFirst({
        where: { membershipId: { startsWith: prefix } },
        orderBy: { membershipId: 'desc' }
      });
      const lastNumber = lastMember?.membershipId?.split('-').pop();
      const nextNumber = lastNumber && !isNaN(Number(lastNumber)) ? Number(lastNumber) + 1 : 1;
      generatedMembershipId = `${prefix}${String(nextNumber).padStart(4, '0')}`;
      generatedMembershipClass = deriveMemberClass(existingTransaction.application.category.categoryCode);
    }

    // Pre-combined APC invoices must be reconciled before collecting/clearing them.
    // A Professional/Technologist upgrade is settled through its assessment-linked invoice.
    if (action === 'Paid' && ['Professional', 'Technologist'].includes(existingTransaction.application?.pendingUpgradeClass || '') && isFirstYearFee) {
      return res.status(409).json({ error: 'This older upgrade invoice needs review by the Secretariat before payment can be verified. Please use the APC + Stamp Fee invoice.', code: 'LEGACY_UPGRADE_INVOICE' });
    }
    const pendingUpgrade = isFirstYearFee && existingTransaction.application?.pendingUpgradeClass === 'Associate'
      ? existingTransaction.application : null;
    let upgradeMembershipId: string | null = null;

    if (action === 'Paid' && isFirstYearFee && pendingUpgrade && pendingUpgrade.pendingUpgradeCertCode) {
      const currentYear = new Date().getFullYear();
      upgradeMembershipId = await nextMembershipId(`RIQS-${currentYear}-${pendingUpgrade.pendingUpgradeCertCode}-`);
    }

    const transactionQueries: any[] = [
      prisma.financialTransaction.update({
        where: { id: transactionId },
        data: {
          status: action as TransactionStatus,
          verifiedByEmail: req.user.email,
          rejectionReason: rejectionReason || null,
          clearedAt: action === 'Paid' ? new Date() : null
        }
      }),
      prisma.auditLog.create({
        data: {
          memberId: existingTransaction.memberId,
          actionByEmail: req.user.email,
          actionType: 'PAYMENT_VERIFICATION',
          details: `Transaction ${transactionId} marked as ${action}.`
        }
      })
    ];

    // Rejecting a manually-uploaded Processing Fee proof only ever updated the transaction row
    // itself — Application.status was left untouched. For an application already past Draft
    // (Under_Review/Pending_Approval — see submitApplication's Pending_Verification-accepting
    // gate), that meant the applicant was never told anything was wrong at all: the application
    // sat in limbo with a dead Failed fee forever, invisible on their own read-only application
    // page (which only shows the payment prompt while status is Draft/Correction_Required), with
    // no route back to re-upload. Send it back to Correction_Required here too — the same state
    // handleReviewerAction/handleApproverDecision's ReturnForCorrection already puts a content
    // correction into — with a reviewerNotes entry so the applicant sees exactly why (surfaced by
    // getProfile's own Correction_Required statusHistory lookup, same mechanism as any other
    // correction reason).
    const applicationBeingReviewed = existingTransaction.application;
    if (
      existingTransaction.txType === 'Processing_Fee' &&
      action === 'Failed' &&
      applicationBeingReviewed &&
      ['Under_Review', 'Pending_Approval'].includes(applicationBeingReviewed.status || '')
    ) {
      transactionQueries.push(
        prisma.application.update({
          where: { id: applicationBeingReviewed.id },
          data: { status: 'Correction_Required', updatedAt: new Date() }
        }),
        prisma.applicationStatusHistory.create({
          data: {
            applicationId: applicationBeingReviewed.id,
            changedByEmail: req.user.email,
            oldStatus: applicationBeingReviewed.status,
            newStatus: 'Correction_Required',
            reviewerNotes: `Your processing fee payment proof was rejected: ${rejectionReason}. Please re-upload a valid proof of payment to continue.`
          }
        })
      );
    }

    if (action === 'Paid' && (existingTransaction.txType === 'First_Year_Fee' || existingTransaction.txType === 'Annual_Renewal')) {
      const now = new Date();
      const effectiveExpiry = membershipPaymentExpiry(existingTransaction.member.membershipExpiresAt, existingTransaction.membershipCoverageUntil, existingTransaction.application?.approvedAt ?? now);
      const canReactivate = existingTransaction.txType === 'Annual_Renewal' && existingTransaction.member.renewalDeactivatedAt && now < deactivationDate(renewalCycle(effectiveExpiry).dueAt);
      transactionQueries.push(prisma.member.update({ where: { id: existingTransaction.memberId }, data: {
        membershipExpiresAt: effectiveExpiry, ...(canReactivate ? { renewalDeactivatedAt: null } : {})
      } }));
      if (canReactivate) transactionQueries.push(prisma.auditLog.create({ data: {
        memberId: existingTransaction.memberId, actionByEmail: req.user.email, actionType: 'RENEWAL_ACCOUNT_REACTIVATED', details: `Renewal invoice ${transactionId} cleared; account reactivated.`
      } }));
    }

    if (generatedMembershipId && generatedMembershipClass) {
      transactionQueries.push(
        prisma.member.update({
          where: { id: existingTransaction.memberId },
          data: {
            membershipId: generatedMembershipId,
            membershipClass: generatedMembershipClass as any,
            // Being Technologist/Professional no longer grants the Mentor role automatically —
            // members now either apply (mentorApplicationController.requestMentorStatus) or an
            // Admin/Approver promotes them directly from their profile.
            updatedAt: new Date()
          }
        })
      );
    }

    if (upgradeMembershipId && pendingUpgrade) {
      transactionQueries.push(
        prisma.member.update({
          where: { id: existingTransaction.memberId },
          data: {
            membershipId: upgradeMembershipId,
            membershipClass: pendingUpgrade.pendingUpgradeClass as any,
            updatedAt: new Date()
          }
        }),
        prisma.application.update({
          where: { id: pendingUpgrade.id },
          data: {
            categoryId: pendingUpgrade.pendingUpgradeCategoryId!,
            pendingUpgradeClass: null,
            pendingUpgradeCategoryId: null,
            pendingUpgradeCertCode: null,
            pendingUpgradePromoteToMentor: false
          }
        }),
        prisma.auditLog.create({
          data: {
            memberId: existingTransaction.memberId,
            actionByEmail: req.user.email,
            actionType: 'MEMBERSHIP_UPGRADE_ACTIVATED',
            details: `Upgrade invoice cleared. Membership upgraded to ${pendingUpgrade.pendingUpgradeClass}. New ID: ${upgradeMembershipId}.`
          }
        })
      );

    }

    const [updatedTransaction] = await prisma.$transaction(transactionQueries);
    if (action === 'Paid' && ['First_Year_Fee', 'Annual_Renewal'].includes(existingTransaction.txType)) {
      await prepareNextRenewalInvoice(existingTransaction.memberId);
    }

    if (generatedMembershipId) {
      try {
        await sendMail(existingTransaction.member.email, 'membershipActivated', {
          name: existingTransaction.member.fullName,
          membershipId: generatedMembershipId,
          category: existingTransaction.application?.category?.categoryName || ''
        });
      } catch (mailErr: any) {
        console.warn('[Verify Payment] Membership activation email failed:', mailErr.message);
      }
    }

    if (upgradeMembershipId && pendingUpgrade) {
      try {
        await sendMail(existingTransaction.member.email, 'membershipActivated', {
          name: existingTransaction.member.fullName,
          membershipId: upgradeMembershipId,
          category: pendingUpgrade.pendingUpgradeCategory?.categoryName || ''
        });
      } catch (mailErr: any) {
        console.warn('[Verify Payment] Upgrade activation email failed:', mailErr.message);
      }
    }

    if (action === 'Paid') {
      try {
        await issuePaymentReceipt(transactionId);
      } catch (receiptErr: any) {
        console.error('[Verify Payment] Receipt issuance failed:', receiptErr.message);
      }
    }

    // Manually-uploaded processing-fee proofs (bank slip / other method) no longer block
    // application submission — the application enters the review queue immediately with the
    // proof Pending_Verification (see applicantController.submitApplication), and is reviewed
    // alongside it. Still notify the member of the outcome either way, since a Failed proof
    // means their application is now under review with an unresolved fee they need to fix.
    if (existingTransaction.txType === 'Processing_Fee' && (action === 'Paid' || action === 'Failed')) {
      try {
        await sendMail(
          existingTransaction.member.email,
          action === 'Paid' ? 'paymentProofCleared' : 'paymentProofFailed',
          {
            name: existingTransaction.member.fullName,
            amount: Number(existingTransaction.amount).toLocaleString(),
            currency: existingTransaction.currency,
            categoryName: existingTransaction.application?.category?.categoryName || '',
            rejectionReason: rejectionReason || 'The submitted proof could not be verified.'
          }
        );
      } catch (mailErr: any) {
        console.error('[Verify Payment] Proof-of-payment result email failed:', mailErr.message);
      }
    }

    return res.status(200).json({ message: (generatedMembershipId || upgradeMembershipId)
      ? 'Payment cleared and membership credentials issued.'
      : `Payment ${action.toLowerCase()}.`, transaction: updatedTransaction });
  } catch (error: any) {
    console.error('[Verify Payment] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error verifying payment.' });
  }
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
  const statusFilter: Prisma.FinancialTransactionWhereInput = (status === 'All' || status === 'all') ? {} : { status: status as TransactionStatus };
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
  if (!applicationId || !mobilephone) {
    return res.status(400).json({ error: 'applicationId and mobilephone are required.' });
  }

  try {
    const application = await prisma.application.findFirst({
      where: {
        id: applicationId,
        memberId: req.user.id
      },
      include: { category: true, member: true }
    });

    const requiresFailedRetry = processingFeeRequiresFailedRetry(application?.status ?? null);
    if (!application || !application.category || requiresFailedRetry === null) {
      return res.status(404).json({ error: 'Application not found or not eligible for payment.' });
    }

    const fee = Number(application.category.processingFee || 0);
    if (fee <= 0) {
      return res.status(400).json({ error: 'This category has no processing fee — you can submit directly.' });
    }

    // A processing fee cleared through ANY channel (including the manual upload/admin-clearance
    // flow) counts as paid — don't make the member pay twice. Must match the CURRENT category's
    // fee though: if they paid for one category then switched to a pricier one before submitting,
    // that older payment doesn't cover the difference and shouldn't waive this one.
    const clearedFee = await prisma.financialTransaction.findFirst({
      where: { applicationId, txType: 'Processing_Fee', status: 'Paid', amount: fee }
    });
    if (clearedFee) {
      return res.status(200).json({ status: 'Paid', transactionId: clearedFee.id, message: 'Processing fee already paid.' });
    }

    // Any unresolved payment for this same fee must block a new collection request,
    // including manual proofs already waiting for staff verification.
    const pendingFee = await prisma.financialTransaction.findFirst({
      where: { applicationId, txType: 'Processing_Fee', status: 'Pending_Verification', amount: fee },
      orderBy: { createdAt: 'desc' }
    });
    if (pendingFee) {
      return res.status(409).json({
        error: pendingFee.providerTransactionId
          ? 'A payment request is already in progress for this application.'
          : 'A processing fee payment is already awaiting verification for this application.',
        ...(pendingFee.providerTransactionId ? { transactionId: pendingFee.id } : {})
      });
    }

    // A submitted application may retry a rejected processing fee, but must not
    // start a brand-new fee obligation while it is already in the review queue.
    const failedFee = await prisma.financialTransaction.findFirst({
      where: { applicationId, txType: 'Processing_Fee', status: 'Failed', amount: fee },
      orderBy: { createdAt: 'desc' }
    });
    if (requiresFailedRetry && !failedFee) {
      return res.status(409).json({ error: 'No failed processing fee for the current application category is available to retry.' });
    }

    const outstandingFee = failedFee || await prisma.financialTransaction.findFirst({
      where: { applicationId, txType: 'Processing_Fee', status: 'Unpaid', amount: fee },
      orderBy: { createdAt: 'desc' }
    });

    const requesttransactionid = `PROC-${applicationId.slice(0, 8)}-${Date.now()}`;

    const { data } = await paymentGateway.requestPayment({
      amount: fee,
      mobilephone: paymentGateway.normalizePhoneNumber(mobilephone),
      requesttransactionid,
      payerCode: application.member.membershipId || application.member.id,
      payerNames: application.member.fullName,
      payerEmail: application.member.email
    });

    if (!data?.success) {
      return res.status(422).json({ error: data?.message || 'Payment request was rejected by the mobile money gateway.', guidance: PAYMENT_RETRY_GUIDANCE });
    }

    const txData = {
      memberId: req.user.id,
      applicationId,
      amount: fee,
      currency: application.category.currency || 'RWF',
      txType: 'Processing_Fee' as TransactionType,
      paymentMethod: 'Mobile_Money' as PaymentMethod,
      transactionReference: requesttransactionid,
      providerTransactionId: requesttransactionid,
      status: 'Pending_Verification' as TransactionStatus,
      rejectionReason: null,
      receiptUrl: null,
      cpdDocumentUrl: null,
      verifiedByEmail: null,
      clearedAt: null
    };

    const transaction = outstandingFee
      ? await prisma.financialTransaction.update({ where: { id: outstandingFee.id }, data: txData })
      : await prisma.financialTransaction.create({ data: txData });

    return await respondToGatewayInitiation(res, transaction, data);
  } catch (err: any) {
    if (err?.status === 400) return res.status(400).json({ error: err.message });
    console.error('[Initiate Processing Fee Payment] Error:', err.message);
    return res.status(500).json({ error: 'Internal server error initiating payment.' });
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
async function settleApcUpgradePayment(transactionId: string, verifiedByEmail?: string) {
  const result = await prisma.$transaction(async tx => {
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
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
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

async function settleCategoryActivation(transactionId: string, verifiedByEmail?: string) {
  const result = await prisma.$transaction(async tx => {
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
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 });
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
  transaction: { id: string; txType: TransactionType; applicationId: string | null; memberId: string },
  gatewayStatus?: string,
  gatewayStatusDesc?: string
) {
  const outcome = paymentOutcome(gatewayStatus);
  const isSuccess = outcome === 'success';
  const isFailure = outcome === 'failure';

  if (!isSuccess && !isFailure) {
    return prisma.financialTransaction.findUniqueOrThrow({ where: { id: transaction.id } });
  }

  if (isSuccess && transaction.txType === 'First_Year_Fee') {
    const current = await prisma.financialTransaction.findUnique({ where: { id: transaction.id } });
    if (current?.categoryActivationAssessmentId) return settleCategoryActivation(transaction.id);
  }
  if (isSuccess && transaction.txType === 'Stamp_Fee') {
    return settleApcUpgradePayment(transaction.id);
  }

  const awaitsCpdReview = isSuccess && transaction.txType === 'Annual_Renewal';

  const updated = await prisma.financialTransaction.update({
    where: { id: transaction.id },
    data: isSuccess
      ? (awaitsCpdReview
          ? { clearedAt: new Date(), rejectionReason: null } // status stays Pending_Verification
          : { status: 'Paid', clearedAt: new Date(), rejectionReason: null })
      : { status: 'Failed', rejectionReason: gatewayStatusDesc || 'Payment was not completed.' }
  });

  if (isSuccess && updated.txType === 'Processing_Fee' && updated.applicationId) {
    try {
      // Student Member applications (teacher-registered) skip the Reviewer phase entirely and
      // go straight to Pending_Approval — finalizeApplicationSubmission doesn't know that
      // shortcut, so route those through the teacher-flow's own finalizer instead.
      const app = await prisma.application.findUnique({
        where: { id: updated.applicationId },
        select: { category: { select: { categoryName: true } } }
      });
      const isStudentApplication = app?.category?.categoryName?.toLowerCase().includes('student');
      if (isStudentApplication) {
        await finalizeStudentApplicationSubmission(updated.applicationId);
      } else {
        await finalizeApplicationSubmission(updated.applicationId);
      }
    } catch (finalizeErr: any) {
      console.error('[Payment Gateway] Auto-finalize after payment failed:', finalizeErr.message);
    }
  }

  if (isSuccess && updated.txType === 'First_Year_Fee') {
    try {
      await finalizeFirstYearFeeGatewayClearance(updated.id);
    } catch (upgradeErr: any) {
      console.error('[Payment Gateway] First-year fee membership activation failed:', upgradeErr.message);
    }
  }

  if (isSuccess) {
    try {
      await issuePaymentReceipt(updated.id);
    } catch (receiptErr: any) {
      console.error('[Payment Gateway] Receipt issuance failed:', receiptErr.message);
    }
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
    ? transaction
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

// Mirrors the First_Year_Fee branch of verifyPayment's manual-clearance logic (membership ID
// issuance for a brand-new member, or activating a pending mentorship/APC upgrade), for a
// payment that cleared automatically through the Mobile Money gateway instead of an admin
// action. Kept as its own copy rather than shared with verifyPayment: that function weaves
// its version into one $transaction batch alongside the admin's own audit trail entry, which
// doesn't apply here.
async function finalizeFirstYearFeeGatewayClearance(transactionId: string) {
  const transaction = await prisma.financialTransaction.findUnique({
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
    const lastMember = await prisma.member.findFirst({
      where: { membershipId: { startsWith: prefix } },
      orderBy: { membershipId: 'desc' }
    });
    const lastNumber = lastMember?.membershipId?.split('-').pop();
    const nextNumber = lastNumber && !isNaN(Number(lastNumber)) ? Number(lastNumber) + 1 : 1;
    generatedMembershipId = `${prefix}${String(nextNumber).padStart(4, '0')}`;
    generatedMembershipClass = deriveMemberClass(application.category.categoryCode);
  }

  const pendingUpgrade = application.pendingUpgradeClass === 'Associate' ? application : null;
  let upgradeMembershipId: string | null = null;
  if (pendingUpgrade && pendingUpgrade.pendingUpgradeCertCode) {
    const currentYear = new Date().getFullYear();
    upgradeMembershipId = await nextMembershipId(`RIQS-${currentYear}-${pendingUpgrade.pendingUpgradeCertCode}-`);
  }

  const ops: any[] = [prisma.member.update({ where: { id: member.id }, data: {
    membershipExpiresAt: membershipPaymentExpiry(member.membershipExpiresAt, transaction.membershipCoverageUntil, application.approvedAt ?? transaction.clearedAt ?? new Date())
  } })];
  // A callback from a legacy collection already in flight must retain received funds
  // without silently activating an unpaid APC upgrade or generating a later bill.
  if (['Professional', 'Technologist'].includes(application.pendingUpgradeClass || '')) {
    ops.push(prisma.auditLog.create({ data: { memberId: member.id, actionByEmail: 'system@riqs.rw',
      actionType: 'LEGACY_UPGRADE_PAYMENT_RECORDED', details: `Legacy payment ${transaction.id} received. Upgrade awaits reconciliation with its APC invoice; no additional invoice generated.` } }));
  }


  if (generatedMembershipId && generatedMembershipClass) {
    ops.push(prisma.member.update({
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
      prisma.member.update({
        where: { id: member.id },
        data: {
          membershipId: upgradeMembershipId,
          membershipClass: pendingUpgrade.pendingUpgradeClass as any,
          updatedAt: new Date()
        }
      }),
      prisma.application.update({
        where: { id: pendingUpgrade.id },
        data: {
          categoryId: pendingUpgrade.pendingUpgradeCategoryId!,
          pendingUpgradeClass: null,
          pendingUpgradeCategoryId: null,
          pendingUpgradeCertCode: null,
          pendingUpgradePromoteToMentor: false
        }
      }),
      prisma.auditLog.create({
        data: {
          memberId: member.id,
          actionByEmail: member.email,
          actionType: 'MEMBERSHIP_UPGRADE_ACTIVATED',
          details: `Upgrade invoice cleared via Mobile Money gateway. Membership upgraded to ${pendingUpgrade.pendingUpgradeClass}. New ID: ${upgradeMembershipId}.`
        }
      })
    );

  }

  if (ops.length > 0) {
    await prisma.$transaction(ops);
    await prepareNextRenewalInvoice(member.id);
  }

  if (generatedMembershipId) {
    try {
      await sendMail(member.email, 'membershipActivated', {
        name: member.fullName,
        membershipId: generatedMembershipId,
        category: application.category?.categoryName || ''
      });
    } catch (mailErr: any) {
      console.warn('[Payment Gateway] Membership activation email failed:', mailErr.message);
    }
  }

  if (upgradeMembershipId && pendingUpgrade) {
    try {
      await sendMail(member.email, 'membershipActivated', {
        name: member.fullName,
        membershipId: upgradeMembershipId,
        category: pendingUpgrade.pendingUpgradeCategory?.categoryName || ''
      });
    } catch (mailErr: any) {
      console.warn('[Payment Gateway] Upgrade activation email failed:', mailErr.message);
    }
  }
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
  const transaction = await prisma.financialTransaction.findUnique({ where: { providerTransactionId: requesttransactionid } });
  if (!transaction || !GATEWAY_ENABLED_TX_TYPES.includes(transaction.txType)) return null;
  if (transaction.status !== 'Pending_Verification' || transaction.clearedAt) return transaction;
  return applyGatewayFeeResult(transaction, gatewayStatus, gatewayStatusDesc);
}

// 7. Member-initiated Annual Renewal payment via the same Mobile Money gateway used for the
// Processing Fee in the application flow — mirrors initiateProcessingFeePayment above, but
// this fee is tied to the member directly (renewals happen well after the application is
// submitted/approved) rather than gated behind an in-progress Draft application.
export async function initiateAnnualRenewalPayment(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });

  const { mobilephone, cpdDocumentUrl } = req.body;
  if (!mobilephone) {
    return res.status(400).json({ error: 'mobilephone is required.' });
  }
  // The CPD/Annual Report is a renewal requirement regardless of how the fee itself is paid
  // (the manual receipt-upload path already enforces this on submitPayment) — attach it here
  // too so it's on the transaction for the Admin Assistant to review once the gateway confirms
  // payment, instead of the payment silently skipping that check.
  if (!cpdDocumentUrl) {
    return res.status(400).json({ error: 'cpdDocumentUrl is required — upload your CPD/Annual Report before paying.' });
  }

  try {
    const bundledUpgrade = await prisma.financialTransaction.findFirst({ where: {
      memberId: req.user.id, upgradeAssessmentId: { not: null }, membershipYears: { gt: 0 },
      status: { in: ['Unpaid', 'Failed', 'Pending_Verification'] }
    } });
    if (bundledUpgrade) return res.status(409).json({ error: 'Your outstanding membership year is included in your APC + Stamp Fee invoice. Please pay that invoice.' });
    const member = await prisma.member.findUnique({ where: { id: req.user.id } });
    if (!member) return res.status(404).json({ error: 'Member not found.' });

    const outstandingFee = await ensureMemberRenewalInvoice(req.user.id);
    if (!['Unpaid', 'Failed'].includes(outstandingFee.status || '')) return res.status(409).json({ error: 'This renewal invoice is already paid or awaiting verification.', transactionId: outstandingFee.id });
    const fee = Number(outstandingFee.amount);
    if (req.body.expectedAmount !== undefined && Number(req.body.expectedAmount) !== fee) return res.status(409).json({ error: `The renewal invoice is now ${fee.toLocaleString()} ${outstandingFee.currency}, including late fees. Refresh and review the current total before paying.` });
    if (outstandingFee.currency !== 'RWF') return res.status(400).json({ error: 'Please use bank transfer for this invoice currency.' });
    const requesttransactionid = `RENEW-${req.user.id.slice(0, 8)}-${Date.now()}`;
    const reserved = await prisma.financialTransaction.updateMany({ where: { id: outstandingFee.id, amount: outstandingFee.amount, status: { in: ['Unpaid', 'Failed'] } }, data: {
      paymentMethod: 'Mobile_Money', transactionReference: requesttransactionid, providerTransactionId: requesttransactionid,
      status: 'Pending_Verification', rejectionReason: null, cpdDocumentUrl: cpdDocumentUrl as string
    } });
    if (!reserved.count) return res.status(409).json({ error: 'The renewal invoice changed or a payment is already in progress. Refresh and try again.' });
    const { data } = await paymentGateway.requestPayment({
      amount: fee, mobilephone: paymentGateway.normalizePhoneNumber(mobilephone), requesttransactionid,
      payerCode: member.membershipId || member.id, payerNames: member.fullName, payerEmail: member.email
    });
    if (!data?.success) {
      await prisma.financialTransaction.updateMany({ where: { id: outstandingFee.id, providerTransactionId: requesttransactionid, status: 'Pending_Verification', clearedAt: null }, data: { status: 'Failed', rejectionReason: data?.message || 'Payment request rejected.' } });
      return res.status(422).json({ error: data?.message || 'Payment request was rejected by the mobile money gateway.', guidance: PAYMENT_RETRY_GUIDANCE });
    }
    const transaction = await prisma.financialTransaction.findUniqueOrThrow({ where: { id: outstandingFee.id } });
    return await respondToGatewayInitiation(res, transaction, data);
  } catch (err: any) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    if (['P2002', 'P2034'].includes(err.code)) return res.status(409).json({ error: 'The renewal invoice changed. Refresh and try again.' });
    console.error('[Initiate Annual Renewal Payment] Error:', err.message);
    return res.status(500).json({ error: 'Internal server error initiating payment.' });
  }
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
      awaitingReview: transaction.status === 'Pending_Verification' && Boolean(transaction.clearedAt)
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

  const { mobilephone } = req.body;
  if (!mobilephone) {
    return res.status(400).json({ error: 'mobilephone is required.' });
  }

  if (txType === 'Stamp_Fee' && !req.body.transactionId) return res.status(400).json({ error: 'transactionId is required.' });
  try {
    const member = await prisma.member.findUnique({ where: { id: req.user.id } });
    if (!member) return res.status(404).json({ error: 'Member not found.' });

    const alreadyInProgress = await prisma.financialTransaction.findFirst({
      where: { memberId: req.user.id, txType, status: 'Pending_Verification', providerTransactionId: { not: null } }
    });
    if (alreadyInProgress) {
      return res.status(409).json({
        error: 'A payment request is already in progress.',
        transactionId: alreadyInProgress.id
      });
    }

    let outstandingFee = await prisma.financialTransaction.findFirst({
      where: { memberId: req.user.id, txType, status: { in: ['Unpaid', 'Failed'] }, ...(txType === 'Stamp_Fee' ? { id: req.body.transactionId, upgradeAssessmentId: { not: null } } : {}) },
      orderBy: { createdAt: 'desc' }
    });
    if (!outstandingFee) {
      return res.status(400).json({ error: 'No outstanding invoice found for your account.' });
    }

    if (txType === 'Stamp_Fee' && outstandingFee.renewalBaseAmount != null) outstandingFee = await prisma.$transaction(tx => refreshRenewalInvoice(tx, outstandingFee!, new Date()), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (txType === 'Stamp_Fee' && outstandingFee.currency !== 'RWF') return res.status(400).json({ error: 'Please use bank transfer for this invoice currency.' });
    if (txType === 'First_Year_Fee' && !outstandingFee.categoryActivationAssessmentId && outstandingFee.applicationId) {
      const pending = await prisma.application.findUnique({ where: { id: outstandingFee.applicationId } });
      if (['Professional', 'Technologist'].includes(pending?.pendingUpgradeClass || '')) {
        return res.status(409).json({ error: 'This older upgrade invoice needs review by the Secretariat. Please use the APC + Stamp Fee invoice.', code: 'LEGACY_UPGRADE_INVOICE' });
      }
    }
    const fee = Number(outstandingFee.amount);
    if (req.body.expectedAmount !== undefined && Number(req.body.expectedAmount) !== fee) return res.status(409).json({ error: 'The invoice total changed, including any late renewal fees. Refresh and review it before paying.' });
    const requesttransactionid = `${txType === 'Stamp_Fee' ? 'APC' : 'FYF'}-${req.user.id.slice(0, 8)}-${Date.now()}`;

    const { data } = await paymentGateway.requestPayment({
      amount: fee,
      mobilephone: paymentGateway.normalizePhoneNumber(mobilephone),
      requesttransactionid,
      payerCode: member.membershipId || member.id,
      payerNames: member.fullName,
      payerEmail: member.email
    });

    if (!data?.success) {
      return res.status(422).json({ error: data?.message || 'Payment request was rejected by the mobile money gateway.', guidance: PAYMENT_RETRY_GUIDANCE });
    }

    const transaction = await prisma.financialTransaction.update({
      where: { id: outstandingFee.id },
      data: {
        paymentMethod: 'Mobile_Money',
        transactionReference: requesttransactionid,
        providerTransactionId: requesttransactionid,
        status: 'Pending_Verification',
        rejectionReason: null
      }
    });

    return await respondToGatewayInitiation(res, transaction, data);
  } catch (err: any) {
    if (err?.status === 400) return res.status(400).json({ error: err.message });
    console.error('[Initiate First Year Fee Payment] Error:', err.message);
    return res.status(500).json({ error: 'Internal server error initiating payment.' });
  }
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
  const { amount, mobilephone, requesttransactionid } = req.body;

  if (!amount || !mobilephone || !requesttransactionid) {
    return res.status(400).json({ error: 'amount, mobilephone and requesttransactionid are required.' });
  }

  try {
    const { httpStatus, data } = await paymentGateway.requestPayment({
      amount, mobilephone, requesttransactionid
    });

    if (data?.success === true) {
      return res.status(200).json(data);
    }

    return res.status(httpStatus >= 400 ? httpStatus : 502).json(data);
  } catch (err: any) {
    if (err?.status === 400) return res.status(400).json({ error: err.message });
    console.error('[Payment Gateway Request] Error:', err.message || err);
    return res.status(500).json({ error: 'Payment gateway unreachable or returned an unexpected error.' });
  }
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
      await resolveProcessingFeePaymentByProviderId(transactionId, transactionStatus, paymentFailureReason({ data: payload }));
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
