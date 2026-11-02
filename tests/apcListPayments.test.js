const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
let payments = [];
const prisma = { apcAssessment: { findMany: async () => [{ id: 'assessment', memberId: 'member', member: {}, application: {} }], count: async () => 1 }, financialTransaction: { findMany: async () => payments } };
const path = require.resolve('../src/config/db');
require.cache[path] = { id: path, filename: path, loaded: true, exports: { prisma } };
const { getAllApc } = require('../src/controllers/adminController');
const years = [{memberId:'member',txType:'First_Year_Fee',status:'Paid'}, {memberId:'member',txType:'Annual_Renewal',status:'Paid'}];
test('APC list exposes invoice readiness and requires both verified APC and two paid years', async () => {
  for (const [rows, expected, status] of [
    [years, false, 'Not_Issued'],
    [[...years,{memberId:'member',upgradeAssessmentId:'assessment',status:'Unpaid'}],false,'Unpaid'],
    [[...years,{memberId:'member',upgradeAssessmentId:'assessment',status:'Pending_Verification'}],false,'Pending_Verification'],
    [[years[0],{memberId:'member',upgradeAssessmentId:'assessment',status:'Paid',membershipYears:0}],false,'Paid'],
    [[...years,{memberId:'member',upgradeAssessmentId:'assessment',status:'Paid',membershipYears:0}],true,'Paid'],
  ]) {
    payments = rows;
    const res = { status(code) {this.code=code;return this;}, json(body) {this.body=body;return this;} };
    await getAllApc({user:{id:'staff'},query:{}},res);
    assert.equal(res.code,200);
    assert.equal(res.body.assessments[0].paymentReadiness.canSchedule,expected);
    assert.equal(res.body.assessments[0].paymentReadiness.status,status);
  }
});
