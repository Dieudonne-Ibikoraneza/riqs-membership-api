const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
let member, payment, stamp, assessments, audits, conflict;
function reset() {
  member = { id: 'member-1', fullName: 'Test', membershipId: 'RIQS-2026-PrQS-0005', membershipClass: 'Professional', membershipExpiresAt: new Date('2026-07-17T17:49:09Z') };
  payment = { id: 'old-upgrade', memberId: member.id, applicationId: 'app-1', txType: 'First_Year_Fee', status: 'Paid', amount: 200000, clearedAt: new Date('2026-11-01T18:24:33Z'), transactionReference: 'verified-upgrade', membershipCoverageUntil: null };
  stamp = { id: 'existing-stamp', amount: 50000, status: 'Unpaid', transactionReference: 'STAMP-RIQS-2026-PrQS-0005-1', upgradeAssessmentId: null };
  assessments = [{ id: 'passed-apc' }]; audits = []; conflict = null;
}
const prisma = {
  financialTransaction: {
    findUnique: async () => ({ ...payment, member }),
    findMany: async () => [stamp],
    findFirst: async () => conflict || (stamp.upgradeAssessmentId ? stamp : null),
    update: async ({ data }) => Object.assign(stamp, data),
  },
  member: { update: async ({ data }) => Object.assign(member, data) },
  apcAssessment: { findMany: async () => assessments },
  auditLog: { findFirst: async () => ({ id: 'verified-activation' }), create: async ({ data }) => { audits.push(data); return data; } },
  $transaction: async callback => callback(prisma),
};
const path = require.resolve('../src/config/db.ts');
require.cache[path] = { id: path, filename: path, loaded: true, exports: { prisma } };
const { repair } = require('../scripts/repair-upgrade-payment.cjs');

test('preview leaves the account unchanged; apply fixes coverage and links only the existing bill', async () => {
  reset(); const original = JSON.stringify({ member, payment, stamp });
  const plan = await repair('verified-upgrade');
  assert.equal(plan.applied, false); assert.equal(plan.newInvoices, 0);
  assert.equal(JSON.stringify({ member, payment, stamp }), original); assert.equal(audits.length, 0);
  await repair('verified-upgrade', true);
  assert.equal(member.membershipExpiresAt.toISOString(), '2026-12-31T23:59:59.000Z');
  assert.equal(stamp.upgradeAssessmentId, 'passed-apc'); assert.equal(stamp.membershipYears, 0);
  assert.deepEqual(stamp.invoiceItems, [{ description: 'APC + Stamp Fee', quantity: 1, unitAmount: 50000, amount: 50000 }]);
  assert.equal(stamp.amount, 50000); assert.equal(stamp.status, 'Unpaid');
  assert.equal(payment.status, 'Paid'); assert.equal(payment.amount, 200000); assert.equal(audits.length, 1);
  const again = await repair('verified-upgrade', true);
  assert.equal(again.extendExpiry, false); assert.equal(again.linkExistingStampToAssessment, false); assert.equal(audits.length, 1);
});
test('repair preserves future coverage and refuses unverified or ambiguous billing', async () => {
  reset(); member.membershipExpiresAt = new Date('2028-12-31'); await repair('verified-upgrade', true);
  assert.equal(member.membershipExpiresAt.toISOString(), '2028-12-31T00:00:00.000Z');
  reset(); payment.status = 'Pending_Verification'; await assert.rejects(repair('verified-upgrade', true), /verified first-year/);
  assert.equal(audits.length, 0);
  reset(); assessments.push({ id: 'another-apc' }); await assert.rejects(repair('verified-upgrade', true), /unambiguous/);
  reset(); conflict = { id: 'another-invoice' }; await assert.rejects(repair('verified-upgrade', true), /Conflicting/);
  assert.equal(audits.length, 0); assert.equal(stamp.status, 'Unpaid');
});
