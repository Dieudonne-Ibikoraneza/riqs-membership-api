import type { PrismaClient } from "@prisma/client";
import { mentorshipCorrectionEmail } from "../config/mentorshipCorrectionEmail";

export function seedMentorshipCorrectionEmail(prisma: Pick<PrismaClient, "emailTemplate">) {
  return prisma.emailTemplate.createMany({
    data: [mentorshipCorrectionEmail],
    skipDuplicates: true,
  });
}

async function main() {
  await import("dotenv/config");
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  try {
    await seedMentorshipCorrectionEmail(prisma);
    console.log("Mentorship correction email template is installed.");
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error("Could not install the mentorship correction email template:", error.message);
    process.exitCode = 1;
  });
}
