const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
process.env.JWT_SECRET = 'renewal-access-test-secret';
let member, failLookup;
const db = require.resolve('../src/config/db.ts');
const prisma = { member: {
  findUnique: async () => { if (failLookup) throw new Error('database unavailable'); return member; },
  findFirst: async () => member,
  update: async ({ data }) => Object.assign(member, data)
} };
require.cache[db] = { id: db, filename: db, loaded: true, exports: { prisma } };
const mail = require.resolve('../src/config/mailer.ts');
require.cache[mail] = { id: mail, filename: mail, loaded: true, exports: { sendMail: async () => {} } };
const { requireAuth } = require('../src/middleware/auth.ts');
const { login, verifyOtp } = require('../src/controllers/authController.ts');
const response = () => ({ status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
function reset() { failLookup = false; member = { id: 'member-1', email: 'test@example.com', fullName: 'Test', passwordHash: bcrypt.hashSync('password', 4), isLocked: false, renewalDeactivatedAt: null, otpCode: '123456', otpExpiresAt: new Date(Date.now() + 60000) }; }
async function authenticated() {
  const token = jwt.sign({ id: 'member-1', role: 'Standard' }, process.env.JWT_SECRET);
  const res = response(); let next = false;
  await requireAuth({ headers: { authorization: `Bearer ${token}` }, query: {} }, res, () => { next = true; });
  return { res, next };
}
test('deactivation blocks login and OTP completion without issuing a token', async () => {
  reset(); member.renewalDeactivatedAt = new Date();
  for (const [handler, body] of [[login, { email: member.email, password: 'password' }], [verifyOtp, { email: member.email, otp: '123456' }]]) {
    const res = response(); await handler({ body }, res);
    assert.equal(res.statusCode, 403); assert.equal(res.body.code, 'RENEWAL_DEACTIVATED'); assert.equal(res.body.token, undefined);
  }
});
test('deactivation invalidates access from an already-issued JWT, and reactivation restores access', async () => {
  reset(); assert.equal((await authenticated()).next, true);
  member.renewalDeactivatedAt = new Date(); const denied = await authenticated();
  assert.equal(denied.next, false); assert.equal(denied.res.statusCode, 403); assert.equal(denied.res.body.code, 'RENEWAL_DEACTIVATED');
  member.renewalDeactivatedAt = null; assert.equal((await authenticated()).next, true);
});
test('expired deletion locks cannot be cancelled by logging in and renewal deactivation is independent of those locks', async () => {
  reset(); member.isLocked = true; member.lockedUntil = new Date('2020-01-01');
  const res = response(); await login({ body: { email: member.email, password: 'password' } }, res);
  assert.equal(res.statusCode, 403); assert.equal(member.isLocked, true); assert.equal((await authenticated()).next, false);
});
test('deleted accounts cannot use their JWT, and database outages return an availability error', async () => {
  reset(); member = null; assert.equal((await authenticated()).res.statusCode, 401);
  reset(); failLookup = true; assert.equal((await authenticated()).res.statusCode, 503);
});
