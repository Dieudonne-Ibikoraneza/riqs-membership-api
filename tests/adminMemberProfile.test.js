const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
let member, audits, failAudit;
const id = '1bd988bf-4145-4fa4-93a9-0e47a020221b';
const select = (row, fields) => Object.fromEntries(Object.keys(fields).map(key => [key, row[key]]));
const tx = {
  member: {
    findUnique: async ({ select: fields }) => member ? select(member, fields) : null,
    update: async ({ data, select: fields }) => { member = { ...member, ...data }; return select(member, fields); }
  },
  auditLog: { create: async ({ data }) => { if (failAudit) throw new Error('Audit unavailable'); audits.push(data); } }
};
const prisma = { $transaction: async operation => {
  const snapshot = structuredClone(member);
  try { return await operation(tx); } catch (error) { member = snapshot; throw error; }
} };
const db = require.resolve('../src/config/db.ts');
require.cache[db] = { id: db, filename: db, loaded: true, exports: { prisma } };
const { updateMemberIdentity } = require('../src/controllers/adminMemberProfileController.ts');
const original = () => ({ id, systemRole: 'Standard', email: 'member@example.com', membershipClass: 'Graduate', fullName: 'Test Member', passwordHash: 'private', phoneNumber: '+250780000001', nationalIdOrPassport: 'ID123', dateOfBirth: new Date('1995-04-02T00:00:00Z'), gender: 'Male' });
function reset() { member = original(); audits = []; failAudit = false; }
async function call(body, role = 'Admin', user = true) {
  const res = { status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
  await updateMemberIdentity({ params: { id }, body, user: user ? { id: 'staff', email: 'staff@example.com', role } : undefined }, res);
  return res;
}

test('Admin and Admin Assistant update only the allowed identity fields with an audit record', async () => {
  for (const role of ['Admin', 'Admin_Assistant']) {
    reset();
    const res = await call({ phoneNumber: '+250 780 000 002', nationalIdOrPassport: 'P123456', dateOfBirth: '1996-02-29', gender: 'Female' }, role);
    assert.equal(res.body.message, 'Member profile updated.');
    assert.equal(member.phoneNumber, '+250 780 000 002');
    assert.equal(member.dateOfBirth.toISOString(), '1996-02-29T00:00:00.000Z');
    assert.equal(member.gender, 'Female');
    assert.equal(member.email, 'member@example.com'); assert.equal(member.membershipClass, 'Graduate');
    assert.equal(res.body.member.passwordHash, undefined); assert.equal(res.body.member.email, undefined);
    assert.equal(audits.length, 1); assert.equal(audits[0].actionByEmail, 'staff@example.com');
    assert.equal(JSON.parse(audits[0].details).changes.nationalIdOrPassport.before, 'ID123');
  }
});
test('other roles and unauthenticated callers cannot edit profiles', async () => {
  for (const role of ['Standard', 'Mentor', 'Approver', 'Reviewer', 'Head_Reviewer', 'Teacher']) {
    reset(); assert.equal((await call({ phoneNumber: '+250780000002' }, role)).statusCode, 403);
    assert.equal(member.phoneNumber, original().phoneNumber); assert.equal(audits.length, 0);
  }
  assert.equal((await call({ gender: 'Female' }, 'Admin', false)).statusCode, 401);
});
test('email, category, account privileges and other unexpected fields are rejected atomically', async () => {
  for (const extra of [{ email: 'new@example.com' }, { categoryId: 'new' }, { membershipClass: 'Professional' }, { systemRole: 'Admin' }, { membershipExpiresAt: '2099-01-01' }, { fullName: 'Changed' }]) {
    reset(); const res = await call({ gender: 'Female', ...extra });
    assert.equal(res.statusCode, 400); assert.equal(member.gender, 'Male'); assert.equal(audits.length, 0);
  }
});
test('invalid dates, future birthdays, invalid phone numbers and empty patches are rejected', async () => {
  for (const body of [{}, { dateOfBirth: '2026-02-30' }, { dateOfBirth: '2999-01-01' }, { phoneNumber: 'bad phone' }, { phoneNumber: '+' }, { nationalIdOrPassport: ' ' }, { gender: 'arbitrary' }]) {
    reset(); assert.equal((await call(body)).statusCode, 400); assert.equal(audits.length, 0);
  }
});
test('no-op updates do not create audits; nullable identity fields can be cleared explicitly', async () => {
  reset(); await call({ phoneNumber: member.phoneNumber }); assert.equal(audits.length, 0);
  await call({ dateOfBirth: null, nationalIdOrPassport: null });
  assert.equal(member.dateOfBirth, null); assert.equal(member.nationalIdOrPassport, null);
  assert.equal(member.phoneNumber, original().phoneNumber); assert.equal(audits.length, 1);
});
test('staff accounts are excluded, missing members return 404, and failed audits roll back updates', async () => {
  reset(); member.systemRole = 'Admin'; assert.equal((await call({ gender: 'Female' })).statusCode, 403);
  reset(); member = null; assert.equal((await call({ gender: 'Female' })).statusCode, 404);
  reset(); failAudit = true; assert.equal((await call({ gender: 'Female' })).statusCode, 500);
  assert.equal(member.gender, 'Male'); assert.equal(audits.length, 0);
});
