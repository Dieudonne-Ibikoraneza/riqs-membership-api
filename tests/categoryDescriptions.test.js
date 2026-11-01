const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
const { normalizeCategoryDescription } = require('../src/services/categoryDescription.ts');

test('rich descriptions preserve headings, emphasis, lists, alignment and safe links', () => {
  const html = normalizeCategoryDescription('<h2>Membership</h2><p style="text-align:center"><strong>Welcome</strong> <em>applicants</em> <u>note</u></p><ul><li>First</li></ul><ol><li>Second</li></ol><blockquote>Guidance</blockquote><a href="https://example.org/guide">Guide</a>');
  for (const tag of ['<h2>', '<strong>', '<em>', '<u>', '<ul>', '<ol>', '<li>', '<blockquote>']) assert.ok(html.includes(tag), tag);
  assert.match(html, /text-align:center/); assert.match(html, /href="https:\/\/example.org\/guide"/);
  assert.match(html, /target="_blank"/); assert.match(html, /rel="noopener noreferrer"/);
});
test('descriptions strip scripts, embedded resources, event handlers, unsafe CSS and unsafe links', () => {
  const html = normalizeCategoryDescription('<script>alert(1)</script><style>body{display:none}</style><iframe src="https://example.org"></iframe><img src=x onerror=alert(2)><p onclick="evil()" style="color:red;background:url(https://example.org/track);position:fixed;text-align:right">Safe</p><a href="jav&#x61;script:alert(3)" onclick="evil()">Unsafe</a><a href="data:text/html,evil">Data</a><a href="//example.org">Protocol relative</a>');
  for (const unsafe of ['script', 'iframe', '<img', 'onclick', 'onerror', 'background', 'position:', 'javascript', 'href="data:', 'href="//']) assert.ok(!html.includes(unsafe), unsafe);
  assert.match(html, /text-align:right/); assert.match(html, /Safe/);
});
test('relative, mail and telephone links are supported; blank and invalid descriptions are handled', () => {
  for (const url of ['/guide', '#requirements', 'mailto:info@example.org', 'tel:+250123456789']) assert.ok(normalizeCategoryDescription(`<a href="${url}">Link</a>`).includes(`href="${url}"`));
  assert.equal(normalizeCategoryDescription('<p><br></p>'), ''); assert.equal(normalizeCategoryDescription(null), '');
  assert.throws(() => normalizeCategoryDescription({ html: '<p>bad</p>' }), /must be text/);
  assert.throws(() => normalizeCategoryDescription('x'.repeat(50001)), /50,000/);
});

const db = require.resolve('../src/config/db.ts');
let category, writes;
const prisma = { membershipCategory: {
  findMany: async () => [category], findUnique: async () => category,
  create: async ({ data }) => { writes++; return category = { id: 'category-1', ...data }; },
  update: async ({ data }) => { writes++; return category = { ...category, ...data }; }
} };
require.cache[db] = { id: db, filename: db, loaded: true, exports: { prisma } };
const { createCategory, updateCategory, getCategoryById, getAllCategories } = require('../src/controllers/categoryController.ts');
async function call(handler, body = {}) { const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } }; await handler({ params: { id: 'category-1' }, query: {}, body }, res); return res; }
const base = { location: 'Rwandan', entity_type: 'Individual', category_name: 'Administrator-defined Name', category_code: 'GrQS', annual_renewal_fee: 50000, processing_fee: 10000 };
test('administrator descriptions persist and the public API returns exact names and formatted text', async () => {
  writes = 0;
  const created = await call(createCategory, { ...base, description: '<p><b>Apply here</b></p><ol><li>Upload documents</li></ol>' });
  assert.equal(created.statusCode, 201); assert.equal(category.categoryName, base.category_name);
  assert.ok(category.description.includes('<ol>'));
  const updated = await call(updateCategory, { category_name: 'Renamed by Administrator', description: '<p><a href="https://example.org">Read more</a></p><script>bad()</script>' });
  assert.equal(updated.statusCode, 200); assert.ok(!category.description.includes('script'));
  for (const handler of [getCategoryById, getAllCategories]) {
    const response = await call(handler); const c = response.body.category || response.body.categories[0];
    assert.equal(c.category_name, 'Renamed by Administrator'); assert.equal(c.description, category.description);
  }
  const savedDescription = category.description;
  await call(updateCategory, { annual_renewal_fee: 75000 }); assert.equal(category.description, savedDescription);
  await call(updateCategory, { description: '' }); assert.equal(category.description, '');
});
test('invalid descriptions are rejected without writing and categories have initial guidance', async () => {
  writes = 0;
  assert.equal((await call(createCategory, { ...base, description: ['invalid'] })).statusCode, 400); assert.equal(writes, 0);
  const created = await call(createCategory, base); assert.equal(created.statusCode, 201); assert.ok(created.body.category.description);
  const before = writes; assert.equal((await call(updateCategory, { description: 'x'.repeat(50001) })).statusCode, 400); assert.equal(writes, before);
});
