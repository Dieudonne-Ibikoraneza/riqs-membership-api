const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
require('ts-node/register');
const { importMembershipExpiry } = require('../src/services/importMembershipExpiry');
const filename = path.resolve(__dirname, '../../frontend/src/lib/membershipExpiry.ts');
const loaded = new Module(filename, module);
loaded.filename = filename;
loaded._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, filename);
const { isMembershipExpired } = loaded.exports;

test('membership status identifies expired and extended paid coverage', () => {
  const expiry = '2027-11-04T08:00:00Z';
  assert.equal(isMembershipExpired(expiry, +new Date('2027-11-04T07:59:59Z')), false);
  assert.equal(isMembershipExpired(expiry, +new Date(expiry)), true);
  assert.equal(isMembershipExpired('2028-11-04T08:00:00Z', +new Date(expiry)), false);
  assert.equal(isMembershipExpired('invalid-date'), true);
});
test('imports use the import year and expire at the end of December 31 in Kigali', () => {
  for (const year of [2026, 2027, 2035]) {
    const expiry = importMembershipExpiry(new Date(`${year}-05-04T12:00:00Z`));
    assert.equal(expiry.toISOString(), `${year}-12-31T21:59:59.999Z`);
    assert.equal(isMembershipExpired(expiry.toISOString(), +new Date(`${year}-12-31T20:00:00Z`)), false);
    assert.equal(isMembershipExpired(expiry.toISOString(), +new Date(`${year + 1}-01-01T00:00:00+02:00`)), true);
  }
  assert.equal(importMembershipExpiry(new Date('2026-12-31T22:00:00Z')).toISOString(), '2027-12-31T21:59:59.999Z');
});
