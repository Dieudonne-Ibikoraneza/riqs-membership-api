const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
const id = require.resolve('../src/config/db.ts');
let category, saved;
const prisma = { membershipCategory: {
  findUnique: async () => category,
  update: async ({ data }) => { saved = data; return category = { ...category, ...data }; },
  create: async ({ data }) => { saved = data; return category = { id: 'category-1', ...data }; }
} };
require.cache[id] = { id, filename: id, loaded: true, exports: { prisma } };
const { createCategory, updateCategory, getCategoryById } = require('../src/controllers/categoryController.ts');
const res = () => ({ status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
async function call(handler, body = {}) { const r = res(); await handler({ params: { id: 'category-1' }, body }, r); return r; }
const base = { location: 'Rwandan', entity_type: 'Individual', category_name: 'Graduate', category_code: 'GrQS', processing_fee: 10000 };
test('a category is created with one annual fee, used by first-year callers too', async () => {
  const r = await call(createCategory, { ...base, annual_renewal_fee: 50000 });
  assert.equal(r.statusCode, 201);
  assert.equal(saved.annualRenewalFee, 50000); assert.equal(saved.firstYearFee, undefined);
  assert.equal(r.body.category.first_year_fee, 50000); assert.equal(r.body.category.annual_renewal_fee, 50000);
});
test('updating the canonical annual fee updates every exposed fee pointer', async () => {
  await call(createCategory, { ...base, annual_renewal_fee: 50000 });
  const r = await call(updateCategory, { annual_renewal_fee: 75000, first_year_fee: 123 });
  assert.equal(r.statusCode, 200); assert.equal(saved.annualRenewalFee, 75000); assert.equal(saved.firstYearFee, undefined);
  const fetched = await call(getCategoryById);
  assert.equal(fetched.body.category.first_year_fee, 75000); assert.equal(fetched.body.category.annual_renewal_fee, 75000);
});
test('legacy clients can set the same single fee and a zero fee remains zero', async () => {
  await call(createCategory, { ...base, first_year_fee: 50000 });
  const r = await call(updateCategory, { first_year_fee: 0 });
  assert.equal(r.statusCode, 200); assert.equal(saved.annualRenewalFee, 0);
  assert.equal(r.body.category.first_year_fee, 0); assert.equal(r.body.category.annual_renewal_fee, 0);
});
