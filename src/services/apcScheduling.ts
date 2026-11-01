import { Prisma } from '@prisma/client';
import { prisma } from '../config/db';
import { sendRawMail } from '../config/mailer';
import { createUpgradeInvoice, invoiceHtml, InvoiceItem, paidMembershipYears } from './upgradeBilling';

export const APC_PAYMENT_REQUIRED = 'Cannot schedule this assessment. The APC + Stamp Fee and any outstanding membership fees needed to cover two membership years must be paid and verified first.';

export async function ensureApcInvoice(tx: Prisma.TransactionClient, assessmentId: string) {
  const assessment = await tx.apcAssessment.findUnique({ where: { id: assessmentId }, include: { application: { include: { category: true } }, member: true } });
  if (!assessment) throw new Error('APC assessment not found.');
  const existing = await tx.financialTransaction.findFirst({ where: { upgradeAssessmentId: assessmentId } });
  if (existing) return { assessment, invoice: existing, created: false };
  const source = assessment.application.category;
  const targetCode = ['GrQS', 'AsQS'].includes(source.categoryCode) ? 'PrQS' : ['GrQST', 'AsQST'].includes(source.categoryCode) ? 'TcQS' : null;
  if (!targetCode) throw new Error('A valid Graduate or Associate category is required for APC scheduling.');
  const target = await tx.membershipCategory.findFirst({ where: { categoryCode: targetCode, entityType: 'Individual', location: source.location } });
  if (!target) throw new Error('The destination APC membership category is not configured.');
  let invoice = await createUpgradeInvoice(tx, assessmentId, assessment.application, target, assessment.member.membershipExpiresAt);
  if (Number(invoice.amount) === 0) {
    invoice = await tx.financialTransaction.update({ where: { id: invoice.id }, data: { status: 'Paid', clearedAt: new Date() } });
    await tx.apcAssessment.update({ where: { id: assessmentId }, data: { stampFeePaid: true } });
    if (invoice.membershipCoverageUntil) await tx.member.update({ where: { id: assessment.memberId }, data: { membershipExpiresAt: invoice.membershipCoverageUntil } });
  }
  return { assessment, invoice, created: true };
}

export async function apcSchedulingPaymentError(tx: Prisma.TransactionClient, prepared: Awaited<ReturnType<typeof ensureApcInvoice>>) {
  const payments = await tx.financialTransaction.findMany({ where: { memberId: prepared.assessment.memberId } });
  return prepared.invoice.status === 'Paid' && paidMembershipYears(payments) >= 2 ? null : APC_PAYMENT_REQUIRED;
}

export async function notifyApcInvoice(prepared: Awaited<ReturnType<typeof ensureApcInvoice>>) {
  if (!prepared.created || Number(prepared.invoice.amount) === 0) return;
  const { invoice, assessment } = prepared;
  try {
    await sendRawMail({
      to: assessment.member.email,
      subject: 'RIQS APC Assessment — Payment Required Before Scheduling',
      html: `<p>Dear ${assessment.member.fullName},</p><p>Your mentorship has been approved for APC. Before your assessment can be scheduled, please pay the APC + Stamp Fee and any unpaid membership year shown below.</p>${invoiceHtml(invoice.transactionReference, invoice.currency, invoice.invoiceItems as InvoiceItem[])}<p><a href="${process.env.FRONTEND_URL || 'http://localhost:3000'}/dashboard/payments">View and pay your invoice</a>. Payment permits assessment scheduling; the membership upgrade still requires a passed assessment and council approval.</p>`
    });
  } catch (error: any) {
    await prisma.auditLog.create({ data: { memberId: assessment.memberId, actionByEmail: 'system@riqs.rw', actionType: 'EMAIL_SEND_FAILED', details: `APC invoice ${invoice.id} email failed: ${error.message}` } });
  }
}

export async function prepareApcBilling(assessmentId: string) {
  const prepared = await prisma.$transaction(tx => ensureApcInvoice(tx, assessmentId), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch(error => {
    // A membership proof already under review must settle before the shortfall can be priced.
    // The Requested assessment stays blocked, and scheduling retries prepare its invoice.
    if (error.message === 'MEMBERSHIP_PAYMENT_PENDING') return null;
    throw error;
  });
  if (!prepared) return null;
  await notifyApcInvoice(prepared);
  return prepared.invoice;
}
