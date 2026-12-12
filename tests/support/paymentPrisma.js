// Extend older controller fixtures with the new durable collection-attempt table.
function paymentPrisma(prisma) {
  const attempts = [];
  prisma.$queryRaw = async () => [];
  prisma.member.findUniqueOrThrow = prisma.member.findUnique;
  prisma.uploadedDocument ||= { findFirst: async ({ where }) => ({ id: where.id, applicationId: where.applicationId }) };
  prisma.auditLog ||= { create: async ({ data }) => data };
  prisma.gatewayPaymentAttempt = {
    findMany: async () => [],
    create: async ({ data }) => {
      const attempt = { id: `attempt-${attempts.length}`, status: 'Pending_Verification', ...data };
      attempts.push(attempt);
      return attempt;
    },
    findFirst: async ({ where }) => attempts.find(attempt => attempt.transactionId === where.transactionId
      && (where.status.in || [where.status]).includes(attempt.status)) || null,
    findUnique: async ({ where, include }) => {
      const attempt = attempts.find(attempt => attempt.providerReference === where.providerReference);
      if (!attempt) return null;
      return include?.transaction ? { ...attempt, transaction: await prisma.financialTransaction.findUnique({ where: { id: attempt.transactionId } }) } : attempt;
    },
    update: async ({ where, data }) => Object.assign(attempts.find(attempt => attempt.id === where.id), data)
  };
  return () => { attempts.length = 0; };
}

module.exports = { paymentPrisma };
