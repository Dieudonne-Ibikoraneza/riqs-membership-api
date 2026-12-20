import { RIQS_CONTACT } from '../config/riqs-contact';
import { prisma } from '../config/db';
import cron from 'node-cron';
import { sendRawMail } from '../config/mailer';
import { buildDeleteNotificationEmail } from '../controllers/adminController';
import { runRenewalChecks } from '../services/renewalBilling';
import { RENEWAL_CRON, RENEWAL_TIMEZONE } from '../services/renewalPolicy';

// This cleanup only deletes accounts explicitly locked with an expired deletion deadline.
// Renewal deactivation uses its own field and never enters this cleanup path.
export async function cleanupExpiredLockedAccounts(now = new Date()) {
  const accounts = await prisma.member.findMany({ where: { isLocked: true, lockedUntil: { lte: now } } });
  for (const account of accounts) {
    try {
      const deleted = await prisma.member.deleteMany({ where: { id: account.id, isLocked: true, lockedUntil: { lte: now } } });
      if (!deleted.count) continue;
      await sendRawMail({ to: account.email, subject: 'RIQS Account Deleted', html: buildDeleteNotificationEmail(account.fullName) });
    } catch (error: any) { console.error('[Account Cleanup]', error.message); }
  }
}

export async function runMentorshipChecks(now = new Date()) {
    try {
      const twoYearsAgo = new Date(now);
      twoYearsAgo.setFullYear(twoYearsAgo.getFullYear() - 2);

      // Graduate members approved 2+ years ago with no passing APC and still Graduate class
      const eligibleForAssociate = await prisma.application.findMany({
        where: {
          status: 'Approved',
          approvedAt: { lte: twoYearsAgo },
          category: { categoryCode: { in: ['GrQST', 'GrQS'] } },
          member: { membershipClass: 'Graduate' },
          apcAssessments: { none: { status: { in: ['Passed'] } } }
        },
        include: { member: true, category: true }
      });

      if (eligibleForAssociate.length > 0) {
        console.log(`[Cron Jobs] Found ${eligibleForAssociate.length} members eligible for Associate class upgrade.`);
        for (const app of eligibleForAssociate) {
          // Check if we've already sent a notification recently (audit log check)
          const recentNotification = await prisma.auditLog.findFirst({
            where: {
              memberId: app.member.id,
              actionType: 'ASSOCIATE_ELIGIBLE_NOTIFIED',
              createdAt: { gte: new Date(new Date(now).setMonth(new Date(now).getMonth() - 1)) }
            }
          });
          if (recentNotification) continue;

          // Log that we sent the notification
          await prisma.auditLog.create({
            data: {
              memberId: app.member.id,
              actionByEmail: 'system@riqs.rw',
              actionType: 'ASSOCIATE_ELIGIBLE_NOTIFIED',
              details: `Member ${app.member.email} has completed 2 years of mentorship and is eligible for Associate class upgrade.`
            }
          });

          // Notify the member
          const { transporter } = require('../config/mailer');
          transporter.sendMail({
            from: `"RIQS Registry Portal" <${process.env.SMTP_USER}>`,
            to: app.member.email,
            subject: 'Your 2-Year Mentorship is Complete — Next Steps',
            html: `
              <div style="font-family: sans-serif; color: #333;">
                <h2>Mentorship Milestone Reached</h2>
                <p>Dear ${app.member.fullName},</p>
                <p>Congratulations! You have successfully completed your 2-year mentorship period as a ${app.category.categoryName}.</p>
                <p>You now have two options for your next step:</p>
                <ol>
                  <li><strong>Request an APC Board:</strong> Sit for the Assessment of Professional Competency to be upgraded to full Technologist or Professional membership.</li>
                  <li><strong>Associate Membership:</strong> The RIQS Secretariat may award you an Associate membership class without requiring the APC. Please contact us at ${RIQS_CONTACT.email}.</li>
                </ol>
                <br/><p>Best regards,</p><p>RIQS Registration Board</p>
              </div>
            `
          }).catch((err: any) => console.error('[Cron Jobs] Failed to send 2-year completion email:', err.message));

          console.log(`[Cron Jobs] Sent 2-year completion notification to ${app.member.email}`);
        }
      } else {
        console.log('[Cron Jobs] No members found eligible for Associate class upgrade.');
      }
    } catch (error: any) {
      console.error('[Cron Jobs] Error running 2-year mentorship completion job:', error.message);
    }
}

export async function runGatewayReconciliation() {
  try {
    const { reconcilePendingGatewayPayments } = await import('../controllers/paymentController');
    await reconcilePendingGatewayPayments();
  } catch (error: any) { console.error('[Cron Jobs] gateway reconciliation:', error.message); }
}

export async function runScheduledMaintenance(now = new Date()) {
  for (const [name, task] of [
    ['locked account cleanup', cleanupExpiredLockedAccounts],
    ['renewal lifecycle', runRenewalChecks],
    ['mentorship milestones', runMentorshipChecks]
  ] as const) {
    try { await task(now); }
    catch (error: any) { console.error(`[Cron Jobs] ${name}:`, error.message); }
  }
}

export function startCronJobs() {
  console.log('[Cron Jobs] Scheduling maintenance at 00:00 and 12:00 Africa/Kigali.');
  console.log('[Cron Jobs] Checking unresolved provider payments every five minutes.');
  const gateway = cron.schedule('*/5 * * * *', () => runGatewayReconciliation(), {
    timezone: RENEWAL_TIMEZONE, noOverlap: true, name: 'riqs-gateway-reconciliation'
  });
  const maintenance = cron.schedule(RENEWAL_CRON, () => runScheduledMaintenance(), {
    timezone: RENEWAL_TIMEZONE, noOverlap: true, name: 'riqs-twice-daily-maintenance'
  });
  return { gateway, maintenance };
}
