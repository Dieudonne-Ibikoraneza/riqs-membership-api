import { FinancialTransaction, Prisma } from '@prisma/client';
import { prisma } from '../config/db';
import { sendRawMail } from '../config/mailer';
import { disconnectMemberSessions } from '../config/socket';
import { RIQS_CONTACT } from '../config/riqs-contact';
import { deactivationDate, lateFee, lateMonths, reminderStage, renewalCycle, renewalFundsCleared } from './renewalPolicy';
import { invoiceHtml, InvoiceItem } from './upgradeBilling';

export class RenewalBillingError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

// Recalculate from the fixed principal, never from yesterday's total. Pending payment
// attempts/proofs retain their quoted amount until resolved. Cleared money stops accrual.
export async function refreshRenewalInvoice(tx: Prisma.TransactionClient, invoice: FinancialTransaction, now: Date) {
  if (!invoice.renewalDueAt || invoice.renewalBaseAmount == null || renewalFundsCleared(invoice) || invoice.status === 'Pending_Verification') return invoice;
  const months = lateMonths(invoice.renewalDueAt, now);
  const fees = lateFee(invoice.renewalBaseAmount, months);
  const fixedItems = invoice.txType === 'Stamp_Fee' && Array.isArray(invoice.invoiceItems)
    ? (invoice.invoiceItems as InvoiceItem[]).filter(item => !item.description.startsWith('Late renewal fee'))
    : [{ description: `Annual membership fee — ${invoice.renewalYear}`, quantity: 1, unitAmount: Number(fees.principal), amount: Number(fees.principal) }];
  const fixedTotal = fixedItems.reduce((sum, item) => sum.add(item.amount), new Prisma.Decimal(0));
  const total = fixedTotal.add(fees.penalty);
  if (invoice.lateFeeMonths === months && Number(invoice.lateFeeAmount) === Number(fees.penalty) && Number(invoice.amount) === Number(total) && invoice.invoiceItems) return invoice;
  const items = [...fixedItems];
  if (months) items.push({ description: `Late renewal fee (5% × ${months} overdue month${months === 1 ? '' : 's'})`, quantity: months, unitAmount: Number(fees.principal.mul('0.05')), amount: Number(fees.penalty) });
  return tx.financialTransaction.update({ where: { id: invoice.id }, data: { amount: total, lateFeeMonths: months, lateFeeAmount: fees.penalty, invoiceItems: items } });
}

export async function ensureRenewalInvoice(tx: Prisma.TransactionClient, memberId: string, now: Date, allowEarly = false) {
  const member = await tx.member.findUnique({ where: { id: memberId } });
  if (!member?.membershipExpiresAt || !member.membershipId) return null;
  // A council-approved category fee already purchases the next membership year.
  // Wait for that invoice to clear before preparing a further annual renewal.
  const categoryFee = await tx.financialTransaction.findFirst({ where: {
    memberId, categoryActivationAssessmentId: { not: null },
    status: { in: ['Unpaid', 'Failed', 'Pending_Verification'] }
  } });
  if (categoryFee) return null;
  const cycle = renewalCycle(member.membershipExpiresAt);
  if (!allowEarly && now < cycle.noticeStart) return null;
  let invoice = await tx.financialTransaction.findFirst({ where: { memberId, renewalYear: cycle.year } });
  if (!invoice) invoice = await tx.financialTransaction.findFirst({
    where: { memberId, txType: 'Annual_Renewal', renewalYear: null, status: { in: ['Unpaid', 'Failed', 'Pending_Verification'] } }, orderBy: { createdAt: 'asc' }
  });
  if (!invoice) invoice = await tx.financialTransaction.findFirst({ where: {
    memberId, upgradeAssessmentId: { not: null }, membershipYears: { gt: 0 }, status: { in: ['Unpaid', 'Failed', 'Pending_Verification'] }
  } });
  const application = await tx.application.findFirst({ where: { memberId, status: 'Approved' }, orderBy: { createdAt: 'desc' }, include: { category: true } });
  const base = invoice?.renewalBaseAmount ?? (invoice?.txType === 'Stamp_Fee'
    ? (Array.isArray(invoice.invoiceItems) ? (invoice.invoiceItems as InvoiceItem[]).filter(item => /membership fee/i.test(item.description)).reduce((sum, item) => sum + item.amount, 0) : 0)
    : invoice?.amount ?? application?.category.annualRenewalFee ?? (member.countryOfOrigin === 'Rwanda' ? 50000 : 100));
  if (Number(base) <= 0) return null;
  const metadata = {
    renewalYear: cycle.year, renewalDueAt: cycle.dueAt, renewalBaseAmount: base,
    membershipYears: invoice?.membershipYears ?? 1,
    membershipCoverageUntil: invoice?.membershipCoverageUntil ?? cycle.coverageUntil
  };
  const created = !invoice;
  if (!invoice) {
    invoice = await tx.financialTransaction.create({ data: {
      memberId, applicationId: application?.id || null, txType: 'Annual_Renewal', amount: base,
      currency: application?.category.currency || (member.countryOfOrigin === 'Rwanda' ? 'RWF' : 'USD'),
      transactionReference: `RENEW-${member.id}-${cycle.year}`, status: 'Unpaid', ...metadata
    } });
  } else if (invoice.renewalYear == null || invoice.renewalBaseAmount == null || !invoice.renewalDueAt) {
    invoice = await tx.financialTransaction.update({ where: { id: invoice.id }, data: metadata });
  }
  invoice = await refreshRenewalInvoice(tx, invoice, now);
  return { member, invoice, created };
}

export async function ensureMemberRenewalInvoice(memberId: string, now = new Date()) {
  const prepared = await prisma.$transaction(tx => ensureRenewalInvoice(tx, memberId, now, true), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  if (!prepared) throw new RenewalBillingError('No annual renewal fee is due for this membership. Please contact the secretariat.');
  return prepared.invoice;
}

// Payment has already committed. Invoice creation is idempotent and the maintenance
// job retries it if a transient database error prevents immediate preparation.
export async function prepareNextRenewalInvoice(memberId: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(tx => ensureRenewalInvoice(tx, memberId, new Date(), true), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable
      });
    } catch (error: any) {
      if (attempt < 2 && ['P2034', 'P2002'].includes(error.code)) continue;
      console.error(`[Renewal prepayment] Could not prepare next invoice for ${memberId}:`, error.message);
      return null;
    }
  }
}

// Stage claims are durable and shared by every API instance. Failed deliveries release
// their claim; a crash leaves a 30-minute lease before another run can retry.
async function sendRenewalNotice(invoiceId: string, stage: number, now: Date) {
  const notice = await prisma.renewalReminder.upsert({ where: { transactionId_stage: { transactionId: invoiceId, stage } }, update: {}, create: { transactionId: invoiceId, stage } });
  const claimed = await prisma.renewalReminder.updateMany({ where: {
    id: notice.id, sentAt: null, OR: [{ claimedAt: null }, { claimedAt: { lte: new Date(now.getTime() - 30 * 60 * 1000) } }]
  }, data: { claimedAt: now } });
  if (!claimed.count) return;
  try {
    const invoice = await prisma.financialTransaction.findUnique({ where: { id: invoiceId }, include: { member: true } });
    // Recheck the current expiry at delivery: a prepayment may have extended it
    // after the maintenance job selected this notice.
    const outsideReminderWindow = invoice?.member.membershipExpiresAt
      && now < renewalCycle(invoice.member.membershipExpiresAt).noticeStart;
    if (!invoice || renewalFundsCleared(invoice) || outsideReminderWindow || (stage !== -1 && invoice.status === 'Pending_Verification')) {
      // A pending manual proof may still be rejected; do not consume its reminder slot.
      await prisma.renewalReminder.update({ where: { id: notice.id }, data: { claimedAt: null } });
      return;
    }
    if (stage === -1 && !invoice.member.renewalDeactivatedAt) return;
    const deadline = (invoice.member.membershipExpiresAt ?? invoice.renewalDueAt!).toLocaleDateString('en-GB', { timeZone: 'Africa/Kigali', year: 'numeric', month: 'long', day: 'numeric' });
    const subject = stage === -1 ? 'RIQS Membership Account Deactivated — Renewal 12 Months Overdue' : `RIQS Annual Renewal ${invoice.renewalYear} — ${stage > 0 ? `${stage} Month${stage === 1 ? '' : 's'} Reminder` : 'Payment Overdue'}`;
    const content = stage === -1
      ? `<p>Your membership renewal is at least 12 months overdue, so your account has been deactivated. Your records have been retained. Contact <a href="mailto:${RIQS_CONTACT.email}">${RIQS_CONTACT.email}</a> to arrange payment and reactivation.</p>`
      : `<p>Your membership expires on <strong>${deadline}</strong>. Please pay your annual renewal invoice before this deadline. If payment has already been submitted, allow the Secretariat to verify it.</p><p>Late renewal adds 5% of the original annual membership fee per overdue month, without compounding. An account still unpaid after 12 months is deactivated.</p>`;
    const items = Array.isArray(invoice.invoiceItems) ? invoice.invoiceItems as InvoiceItem[] : [{ description: 'Annual membership fee', quantity: 1, unitAmount: Number(invoice.amount), amount: Number(invoice.amount) }];
    await sendRawMail({ to: invoice.member.email, subject, html: `<p>Dear ${invoice.member.fullName},</p>${content}${invoiceHtml(invoice.transactionReference, invoice.currency, items).replace('Upgrade Invoice', 'Renewal Invoice')}<p><a href="${process.env.FRONTEND_URL || 'http://localhost:3000'}/dashboard/payments">View your invoice</a></p>` });
    await prisma.renewalReminder.update({ where: { id: notice.id }, data: { sentAt: now, claimedAt: null, lastError: null } });
  } catch (error: any) {
    await prisma.renewalReminder.update({ where: { id: notice.id }, data: { claimedAt: null, lastError: error.message } });
    console.error('[Renewal Notice] Delivery failed:', error.message);
  }
}

export async function runRenewalChecks(now = new Date()) {
  const members = await prisma.member.findMany({ where: { membershipId: { not: null }, membershipExpiresAt: { not: null } }, select: { id: true } });
  for (const { id } of members) {
    try {
      const prepared = await prisma.$transaction(async tx => {
        const result = await ensureRenewalInvoice(tx, id, now, true);
        if (!result || renewalFundsCleared(result.invoice)) return null;
        if (now < renewalCycle(result.member.membershipExpiresAt!).noticeStart) return null;
        if (now >= deactivationDate(result.invoice.renewalDueAt!) && !result.member.renewalDeactivatedAt) {
          await tx.member.update({ where: { id }, data: { renewalDeactivatedAt: now } });
          await tx.auditLog.create({ data: { memberId: id, actionByEmail: 'system@riqs.rw', actionType: 'RENEWAL_ACCOUNT_DEACTIVATED', details: `Renewal invoice ${result.invoice.id} has been unpaid for 12 months. Account deactivated; records retained.` } });
        }
        return result;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      if (!prepared) continue;
      const stage = reminderStage(prepared.invoice.renewalDueAt!, now);
      if (stage !== null) await sendRenewalNotice(prepared.invoice.id, stage, now);
      else if (now >= deactivationDate(prepared.invoice.renewalDueAt!)) {
        disconnectMemberSessions(id);
        await sendRenewalNotice(prepared.invoice.id, -1, now);
      }
      else {
        const earlierNotice = await prisma.renewalReminder.findFirst({ where: { transactionId: prepared.invoice.id, stage: { in: [1, 2, 3] }, sentAt: { not: null } } });
        if (!earlierNotice) await sendRenewalNotice(prepared.invoice.id, 0, now);
      }
    } catch (error: any) { console.error(`[Renewal Lifecycle] Member ${id}:`, error.message); }
  }
}
