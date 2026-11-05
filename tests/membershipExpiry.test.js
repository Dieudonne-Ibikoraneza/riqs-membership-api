const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
const { membershipPaymentExpiry, addMembershipYears } = require('../src/services/membershipExpiry');
const at = value => new Date(value);
test('approval anniversary and each paid membership year extend coverage', () => {
  const first = membershipPaymentExpiry(null, null, at('2026-11-04T08:00:00Z'));
  assert.equal(first.toISOString(), '2027-11-04T08:00:00.000Z');
  const second = membershipPaymentExpiry(first, null);
  assert.equal(second.toISOString(), '2028-11-04T08:00:00.000Z');
  assert.equal(membershipPaymentExpiry(second, null).toISOString(), '2029-11-04T08:00:00.000Z');
});
test('quoted coverage makes repeated clearance idempotent and never shortens coverage', () => {
  const current = at('2028-11-04T08:00:00Z');
  assert.equal(+membershipPaymentExpiry(current, current), +current);
  assert.equal(+membershipPaymentExpiry(current, at('2027-11-04')), +current);
});
test('December approvals use their anniversary and leap dates clamp safely', () => {
  assert.equal(membershipPaymentExpiry(null, null, at('2026-12-10')).toISOString(), '2027-12-10T00:00:00.000Z');
  assert.equal(addMembershipYears(at('2028-02-29T10:00:00Z')).toISOString(), '2029-02-28T10:00:00.000Z');
  assert.equal(membershipPaymentExpiry(at('2026-12-31'), null).toISOString(), '2027-12-31T00:00:00.000Z');
});
