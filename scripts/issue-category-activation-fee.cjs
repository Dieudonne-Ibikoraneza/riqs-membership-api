require('ts-node/register');
const {prisma}=require('../src/config/db');
const {Prisma}=require('@prisma/client');
const {createCategoryActivationInvoice}=require('../src/services/categoryActivation');
const id=process.argv.find(a=>a.startsWith('--assessment='))?.split('=')[1];
(async()=>{
 if(!id)throw new Error('Provide --assessment=<passed-assessment-id>. Preview is default; --apply saves.');
 const result=await prisma.$transaction(async tx=>{
  const apc=await tx.apcAssessment.findUnique({where:{id},include:{member:true,application:{include:{category:true}}}});
  if(!apc||apc.status!=='Passed'||!apc.approvedAt)throw new Error('A council-confirmed passed assessment is required.');
  const prepaid=await tx.financialTransaction.findFirst({where:{upgradeAssessmentId:id,status:'Paid'}});
  if(!prepaid)throw new Error('Verified APC payment is required.');
  const category=apc.application.category;
  if(!['Professional','Technologist'].includes(apc.member.membershipClass))throw new Error('Use council confirmation for a member who has not already upgraded.');
  if(!process.argv.includes('--apply'))return{preview:true,member:apc.member.fullName,category:category.categoryName,annualFee:category.annualRenewalFee.toString(),currency:category.currency,existingPayments:'preserved',credentials:'held until new annual fee verified'};
  const invoice=await createCategoryActivationInvoice(tx,id,apc.applicationId,apc.memberId,category,apc.member.membershipExpiresAt);
  if(invoice.status!=='Paid'){
   await tx.application.update({where:{id:apc.applicationId},data:{pendingUpgradeClass:apc.member.membershipClass,pendingUpgradeCategoryId:category.id,pendingUpgradeCertCode:category.categoryCode}});
   await tx.apcAssessment.update({where:{id},data:{licenseIssued:false}});
   await tx.auditLog.create({data:{memberId:apc.memberId,actionByEmail:'system@riqs.rw',actionType:'CATEGORY_FEE_AWAITING_PAYMENT',details:`Post-APC category annual fee invoice ${invoice.id} issued under the credential activation policy; existing paid amounts and coverage retained.`}});
  }
  return{member:apc.member.fullName,invoice:invoice.id,status:invoice.status,amount:invoice.amount.toString(),currency:invoice.currency};
 },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,timeout:30000});
 console.log(JSON.stringify(result,null,2));
})().catch(e=>{console.error(e.message);process.exitCode=1}).finally(()=>prisma.$disconnect());
