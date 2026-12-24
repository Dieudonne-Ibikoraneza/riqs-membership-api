#!/usr/bin/env node
// Reconcile an already-verified legacy upgrade. Preview by default; never collects,
// refunds, approves pending proof, changes an amount, creates a bill, or sends mail.
require('ts-node/register');
const { legacyMembershipId } = require('../src/utils/membershipId');
const { prisma } = require('../src/config/db');
const { Prisma } = require('@prisma/client');
// This repair reconciles historical calendar-year payments; it must not purchase a new year.
function membershipPaymentExpiry(current, coverage, paidAt) {
  const local = new Date(paidAt.getTime() + 2 * 60 * 60 * 1000);
  const year = local.getUTCFullYear() + (local.getUTCMonth() === 11 ? 1 : 0);
  const purchased = coverage ?? new Date(Date.UTC(year, 11, 31, 23, 59, 59));
  return current && current > purchased ? current : purchased;
}

async function planRepair(tx, reference) {
  const payment = await tx.financialTransaction.findUnique({ where: { transactionReference: reference }, include: { member: true } });
  if (!payment || payment.txType !== 'First_Year_Fee' || payment.status !== 'Paid' || !payment.clearedAt || !payment.applicationId) throw new Error('A verified first-year upgrade payment is required.');
  const { member } = payment;
  if (!member.membershipId || !['Professional', 'Technologist'].includes(member.membershipClass)) throw new Error('The legacy upgrade must already be activated.');
  const activation = await tx.auditLog.findFirst({ where: {
    memberId: member.id, actionType: 'MEMBERSHIP_UPGRADE_ACTIVATED',
    createdAt: { gte: new Date(payment.clearedAt.getTime() - 5000), lte: new Date(payment.clearedAt.getTime() + 5000) },
    OR: [member.membershipId, legacyMembershipId(member.membershipId)].map(contains => ({ details: { contains } }))
  } });
  if (!activation) throw new Error('No matching upgrade activation audit exists; manual review is required.');
  const assessments = await tx.apcAssessment.findMany({ where: { applicationId: payment.applicationId, memberId: member.id, status: 'Passed', approvedAt: { lte: payment.clearedAt } }, orderBy: { approvedAt: 'desc' } });
  if (assessments.length !== 1) throw new Error('An unambiguous passed APC assessment is required.');
  const assessment = assessments[0];
  const stamps = await tx.financialTransaction.findMany({ where: {
    memberId: member.id, applicationId: payment.applicationId, txType: 'Stamp_Fee',
    transactionReference: { startsWith: `STAMP-${legacyMembershipId(member.membershipId)}-` },
    createdAt: { gte: new Date(payment.clearedAt.getTime() - 5000), lte: new Date(payment.clearedAt.getTime() + 5000) }
  } });
  if (stamps.length !== 1) throw new Error('Exactly one existing stamp invoice from the activation is required; no new invoice will be created.');
  const stamp = stamps[0];
  const linked = await tx.financialTransaction.findFirst({ where: { upgradeAssessmentId: assessment.id } });
  if ((linked && linked.id !== stamp.id) || (stamp.upgradeAssessmentId && stamp.upgradeAssessmentId !== assessment.id)) throw new Error('Conflicting APC invoice; manual review is required.');
  const expiry = membershipPaymentExpiry(member.membershipExpiresAt, payment.membershipCoverageUntil, payment.clearedAt);
  return { payment, member, assessment, stamp, expiry,
    extendExpiry: !member.membershipExpiresAt || expiry > member.membershipExpiresAt,
    linkStamp: !stamp.upgradeAssessmentId,
  };
}
function summary(p) {
  return { member: p.member.fullName, membershipId: p.member.membershipId, paymentReference: p.payment.transactionReference,
    previousExpiry: p.member.membershipExpiresAt, correctedExpiry: p.expiry, extendExpiry: p.extendExpiry,
    existingStampReference: p.stamp.transactionReference, stampAmount: p.stamp.amount.toString(), stampStatus: p.stamp.status,
    linkExistingStampToAssessment: p.linkStamp, pendingRenewals: 'unchanged', newInvoices: 0 };
}
async function repair(reference, apply = false) {
  return prisma.$transaction(async tx => {
    const p = await planRepair(tx, reference);
    if (apply && (p.extendExpiry || p.linkStamp)) {
      if (p.extendExpiry) await tx.member.update({ where: { id: p.member.id }, data: { membershipExpiresAt: p.expiry, updatedAt: new Date() } });
      if (p.linkStamp) await tx.financialTransaction.update({ where: { id: p.stamp.id }, data: {
        upgradeAssessmentId: p.assessment.id, membershipYears: 0, membershipCoverageUntil: p.expiry,
        invoiceItems: [{ description: 'APC + Stamp Fee', quantity: 1, unitAmount: Number(p.stamp.amount), amount: Number(p.stamp.amount) }]
      } });
      await tx.auditLog.create({ data: { memberId: p.member.id, actionByEmail: 'system@riqs.rw', actionType: 'UPGRADE_PAYMENT_RECONCILED',
        details: `Verified legacy upgrade ${p.payment.transactionReference}: expiry ${p.member.membershipExpiresAt?.toISOString()} -> ${p.expiry.toISOString()}; existing stamp invoice ${p.stamp.id} linked to APC ${p.assessment.id}. Amounts, payment statuses and pending renewal proofs preserved.` } });
    }
    return { applied: apply, ...summary(p) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10000, timeout: 30000 });
}
if (require.main === module) {
  const args = process.argv.slice(2);
  const reference = args.find(arg => arg.startsWith('--reference='))?.slice('--reference='.length);
  if (!reference || args.some(arg => arg !== '--apply' && !arg.startsWith('--reference='))) {
    console.error('Usage: node scripts/repair-upgrade-payment.cjs --reference=<verified-upgrade-reference> [--apply]');
    process.exitCode = 1;
    prisma.$disconnect();
  } else {
    repair(reference, args.includes('--apply')).then(result => console.log(JSON.stringify(result, null, 2)))
      .catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
  }
}
module.exports = { planRepair, repair };
