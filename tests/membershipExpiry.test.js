const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
const { membershipPaymentExpiry } = require('../src/services/membershipExpiry');
const at = value => new Date(value);
test('expired membership extends to the paid calendar year and never overwrites future coverage', () => {
  assert.equal(membershipPaymentExpiry(at('2026-07-17'), null, at('2026-11-01')).toISOString(), '2026-12-31T23:59:59.000Z');
  assert.equal(membershipPaymentExpiry(at('2028-12-31'), null, at('2026-11-01')).toISOString(), '2028-12-31T00:00:00.000Z');
  assert.equal(membershipPaymentExpiry(at('2026-07-17'), at('2027-12-31'), at('2026-11-01')).toISOString(), '2027-12-31T00:00:00.000Z');
});
test('December rule uses Kigali time and quoted arrears coverage is respected', () => {
  assert.equal(membershipPaymentExpiry(null, null, at('2026-11-30T22:30:00Z')).toISOString(), '2027-12-31T23:59:59.000Z');
  assert.equal(membershipPaymentExpiry(null, at('2025-12-31'), at('2026-11-01')).toISOString(), '2025-12-31T00:00:00.000Z');
});
