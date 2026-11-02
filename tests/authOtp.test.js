const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
const { generateAuthOtp, developmentOtpEnabled } = require('../src/services/authOtp');
test('fixed OTP is restricted to explicit development, regardless of legacy bypass flag', () => {
  const previous = process.env.NODE_ENV;
  const bypass = process.env.ENABLE_TEST_EMAIL_BYPASS;
  try {
    process.env.NODE_ENV = 'development';
    assert.equal(developmentOtpEnabled(), true);
    assert.equal(generateAuthOtp(), '123456');
    process.env.ENABLE_TEST_EMAIL_BYPASS = 'true';
    for (const environment of ['production', 'test', undefined]) {
      if (environment === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = environment;
      assert.equal(developmentOtpEnabled(), false);
      const codes = new Set(Array.from({ length: 20 }, generateAuthOtp));
      assert.ok(codes.size > 1);
      assert.ok([...codes].every(code => /^[1-9]\d{5}$/.test(code)));
    }
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
    if (bypass === undefined) delete process.env.ENABLE_TEST_EMAIL_BYPASS; else process.env.ENABLE_TEST_EMAIL_BYPASS = bypass;
  }
});
