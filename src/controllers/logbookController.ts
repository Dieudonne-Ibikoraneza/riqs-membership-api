import { Response } from "express";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { objectStorage, DEFAULT_BUCKET } from "../config/storage";
import { AuthenticatedRequest } from "../middleware/auth";
import { prisma } from "../config/db";
import { sendMail } from "../config/mailer";
import { mentorshipCorrectionEmail, mentorshipCorrectionEmailPayload } from "../config/mentorshipCorrectionEmail";

const submitLogSchema = z.object({
  applicationId: z.string().uuid(),
  period: z.string().min(1).max(100),
  entryId: z.string().uuid().optional()
});

const editableDocuments: Prisma.MentorshipAssignmentWhereInput = {
  OR: [
    { upgradeRequested: false },
    { upgradeRequested: null },
    { status: "Correction_Required" },
  ],
};
const documentsLocked = "Mentorship documents are locked during upgrade review.";

function canEditDocuments(assignment: { upgradeRequested: boolean | null; status: string | null } | null) {
  return !assignment?.upgradeRequested || assignment.status === "Correction_Required";
}

function readDocumentStatus(db: Prisma.TransactionClient, applicationId: string) {
  return db.mentorshipAssignment.findUnique({
    where: { applicationId },
    select: { upgradeRequested: true, status: true },
  });
}

// Serialize logbook writes and submission with updates to the assignment (including CPD uploads).
async function lockAssignment(tx: Prisma.TransactionClient, applicationId: string) {
  await tx.$queryRaw`SELECT id FROM mentorship_assignments WHERE application_id = ${applicationId}::uuid FOR UPDATE`;
}

async function discardUnusedUpload(filePath: string) {
  try {
    const { error } = await objectStorage.storage.from(DEFAULT_BUCKET).remove([filePath]);
    if (error) console.error("Unable to remove unused mentorship upload:", error);
  } catch (error) {
    console.error("Unable to remove unused mentorship upload:", error);
  }
}

// Mentorship progression (logbook entries, CPD activities, upgrade requests) is only for a
// member whose application is actually Approved AND whose first-year membership fee is
// cleared — otherwise they can progress through the whole mentorship process for a class
// they've never actually activated. Mirrors the same isFirstYearFeeCleared fallback used on
// the member-facing certificate page: if no First_Year_Fee row exists at all (some categories
// carry a zero fee and never get one, see adminController.handleApproverDecision), fall back to
// trusting membershipId rather than treating "no row" as either paid or unpaid.
async function assertMentorshipEligible(
  applicationId: string,
  memberId: string
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const app = await prisma.application.findUnique({
    where: { id: applicationId },
    include: { member: { select: { membershipId: true, membershipExpiresAt: true } } }
  });
  if (!app) return { ok: false, status: 404, error: "Application not found." };
  if (app.memberId !== memberId) return { ok: false, status: 403, error: "Unauthorized access to this application." };
  if (app.status !== "Approved") {
    return { ok: false, status: 403, error: "Your application must be Approved before you can access mentorship progression." };
  }

  const firstYearFeeTx = await prisma.financialTransaction.findFirst({
    where: { applicationId, txType: "First_Year_Fee" },
    orderBy: { createdAt: "desc" }
  });
  const isFirstYearFeeCleared = firstYearFeeTx ? firstYearFeeTx.status === "Paid" : Boolean(app.member.membershipId);
  if (!isFirstYearFeeCleared) {
    return { ok: false, status: 402, error: "Please pay your first-year membership fee before continuing your mentorship progression." };
  }
  if (app.member.membershipExpiresAt && app.member.membershipExpiresAt <= new Date()) {
    return { ok: false, status: 402, error: "Please renew your membership before continuing your mentorship progression." };
  }

  return { ok: true };
}

export const submitLogbookEntry = async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.file || !req.user) {
      return res.status(400).json({ error: "Access Denied. File payload is missing." });
    }

    const data = submitLogSchema.parse(req.body);

    const eligibility = await assertMentorshipEligible(data.applicationId, req.user.id);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({ error: eligibility.error });
    }

    if (!canEditDocuments(await readDocumentStatus(prisma, data.applicationId))) {
      return res.status(409).json({ error: documentsLocked });
    }
    if (data.entryId && !await prisma.logbookEntry.findFirst({ where: { id: data.entryId, applicationId: data.applicationId } })) {
      return res.status(404).json({ error: "Logbook entry not found." });
    }

    const file = req.file;
    const uniqueName = `logbook_${randomUUID()}_${file.originalname.replace(/\s+/g, "_")}`;
    const filePath = `applications/${data.applicationId}/${uniqueName}`;

    const { error: storageError } = await objectStorage.storage
      .from(DEFAULT_BUCKET)
      .upload(filePath, file.buffer, {
        contentType: file.mimetype,
        cacheControl: "3600",
        upsert: false
      });

    if (storageError) {
      return res.status(500).json({ error: `Storage upload failure: ${storageError.message}` });
    }

    const logEntry = await prisma.$transaction(async tx => {
      await lockAssignment(tx, data.applicationId);
      if (!canEditDocuments(await readDocumentStatus(tx, data.applicationId))) {
        return null;
      }
      if (data.entryId) {
        return tx.logbookEntry.update({
          where: { id: data.entryId, applicationId: data.applicationId },
          data: { documentUrl: filePath }
        });
      }
      return tx.logbookEntry.create({
        data: { applicationId: data.applicationId, period: data.period, documentUrl: filePath }
      });
    });
    if (!logEntry) {
      await discardUnusedUpload(filePath);
      return res.status(409).json({ error: documentsLocked });
    }

    res.status(data.entryId ? 200 : 201).json(logEntry);
  } catch (error: any) {
    console.error("Error submitting logbook entry:", error);
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: "Validation failed", details: error.issues });
    } else {
      res.status(500).json({ error: "Failed to submit logbook entry" });
    }
  }
};

export const getLogbookEntries = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { applicationId } = req.params;
    if (!req.user) return res.status(401).json({ error: "Authentication required." });

    // Same missing-ownership-check shape as getMentorshipProgress below.
    const app = await prisma.application.findUnique({ where: { id: applicationId }, select: { memberId: true } });
    if (!app || app.memberId !== req.user.id) {
      return res.status(403).json({ error: "Unauthorized access to this application's logbook entries." });
    }

    const entries = await prisma.logbookEntry.findMany({
      where: { applicationId },
      orderBy: { createdAt: "desc" }
    });

    res.json(entries);
  } catch (error) {
    console.error("Error fetching logbook entries:", error);
    res.status(500).json({ error: "Failed to fetch logbook entries" });
  }
};

export const getMentorshipProgress = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { applicationId } = req.params;
    if (!req.user) return res.status(401).json({ error: "Authentication required." });

    // Previously missing entirely — any authenticated member could read any application's
    // mentorship progress by supplying an arbitrary applicationId, since nothing here checked
    // it belonged to them.
    const app = await prisma.application.findUnique({ where: { id: applicationId }, select: { memberId: true } });
    if (!app || app.memberId !== req.user.id) {
      return res.status(403).json({ error: "Unauthorized access to this application's mentorship progress." });
    }

    const assignment = await prisma.mentorshipAssignment.findUnique({
      where: { applicationId }
    });

    const entries = await prisma.logbookEntry.findMany({
      where: { applicationId }
    });

    res.json({
      assignment,
      entriesCount: entries.length,
      entries
    });
  } catch (error) {
    console.error("Error fetching mentorship progress:", error);
    res.status(500).json({ error: "Failed to fetch progress" });
  }
};

const uploadReportSchema = z.object({
  applicationId: z.string().uuid(),
  year: z.enum(["1", "2"])
});

export const uploadAnnualReport = async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.file || !req.user) {
      return res.status(400).json({ error: "Access Denied. File is missing." });
    }

    const data = uploadReportSchema.parse(req.body);

    // Previously missing entirely on this endpoint — any authenticated member could attach an
    // CPD activities to someone else's application by supplying their applicationId, since
    // nothing checked ownership at all here (unlike submitLogbookEntry's `app.memberId` check).
    const eligibility = await assertMentorshipEligible(data.applicationId, req.user.id);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({ error: eligibility.error });
    }

    const assignment = await readDocumentStatus(prisma, data.applicationId);
    if (!assignment) return res.status(404).json({ error: "Mentorship assignment not found." });
    if (!canEditDocuments(assignment)) {
      return res.status(409).json({ error: documentsLocked });
    }

    const file = req.file;
    const uniqueName = `cpd_activities_year_${data.year}_${randomUUID()}_${file.originalname.replace(/\s+/g, "_")}`;
    const filePath = `applications/${data.applicationId}/${uniqueName}`;

    const { error: storageError } = await objectStorage.storage
      .from(DEFAULT_BUCKET)
      .upload(filePath, file.buffer, {
        contentType: file.mimetype,
        upsert: false
      });

    if (storageError) throw storageError;

    const [updated] = await prisma.mentorshipAssignment.updateManyAndReturn({
      where: { applicationId: data.applicationId, ...editableDocuments },
      data: data.year === "1" ? { yearOneReportUrl: filePath } : { yearTwoReportUrl: filePath }
    });
    if (!updated) {
      await discardUnusedUpload(filePath);
      return res.status(409).json({ error: documentsLocked });
    }

    res.json(updated);
  } catch (error) {
    console.error("Error uploading CPD activities:", error);
    if (error instanceof z.ZodError) return res.status(400).json({ error: "Validation failed", details: error.issues });
    res.status(500).json({ error: "Failed to upload CPD activities" });
  }
};

const requestUpgradeSchema = z.object({
  applicationId: z.string().uuid(),
  apcReadiness: z.enum(["Ready", "Not_Ready"])
});

export const requestUpgrade = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const data = requestUpgradeSchema.parse(req.body);
    
    if (!req.user) return res.status(401).json({ error: "Authentication required." });
    const eligibility = await assertMentorshipEligible(data.applicationId, req.user.id);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({ error: eligibility.error });
    }

    const result = await prisma.$transaction(async (tx) => {
      await lockAssignment(tx, data.applicationId);
      const assignment = await tx.mentorshipAssignment.findUnique({ where: { applicationId: data.applicationId } });
      if (!assignment) return { status: 404, error: "Mentorship assignment not found." };
      if (!assignment.mentorRegistrationNumber) {
        return { status: 400, error: "A mentor must be assigned before requesting an upgrade." };
      }
      if (assignment.upgradeRequested && !["Correction_Required", "Approved"].includes(assignment.status || "")) {
        return { status: 409, error: "This upgrade is already being reviewed." };
      }
      const logbooks = await tx.logbookEntry.count({ where: { applicationId: data.applicationId } });
      if (logbooks < 2 || !assignment.yearOneReportUrl || !assignment.yearTwoReportUrl) {
        return { status: 400, error: "Upload both logbooks and both years of CPD activities before submitting." };
      }
      const priorPath = assignment.apcReadiness;
      const apcReadiness = assignment.status === "Correction_Required" && (priorPath === "Ready" || priorPath === "Not_Ready")
        ? priorPath : data.apcReadiness;

      await tx.mentorshipReview.deleteMany({ where: { mentorshipAssignmentId: assignment.id } });
      const updated = await tx.mentorshipAssignment.update({
        where: { applicationId: data.applicationId },
        data: {
          upgradeRequested: true,
          apcReadiness,
          mentorRecommended: false,
          mentorNotes: null,
          adminNotes: null,
          agreedReviewPeriodStart: null,
          agreedReviewPeriodEnd: null,
          agreedReviewPeriodMonths: null,
          finalComplianceStatus: null,
          status: "Pending_Mentor"
        }
      });
      return { updated };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result.updated);
  } catch (error) {
    console.error("Error requesting upgrade:", error);
    if (error instanceof z.ZodError) return res.status(400).json({ error: "Validation failed", details: error.issues });
    res.status(500).json({ error: "Failed to request upgrade" });
  }
};

const submitMentorRecSchema = z.object({
  applicationId: z.string().uuid(),
  recommend: z.boolean(),
  mentorNotes: z.string().trim().max(2000).optional()
});

export const submitMentorRecommendation = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const data = submitMentorRecSchema.parse(req.body);
    if (!req.user) return res.status(401).json({ error: "Authentication required." });
    const assignment = await prisma.mentorshipAssignment.findUnique({
      where: { applicationId: data.applicationId },
      include: { application: { select: { member: { select: { email: true, fullName: true } } } } }
    });
    if (!assignment) return res.status(404).json({ error: "Mentorship assignment not found." });

    const mentor = await prisma.member.findUnique({
      where: { id: req.user.id },
      select: { membershipId: true, systemRole: true }
    });
    if (mentor?.systemRole !== "Mentor" || !mentor.membershipId || assignment.mentorRegistrationNumber !== mentor.membershipId) {
      return res.status(403).json({ error: "Only the assigned mentor can submit this recommendation." });
    }
    if (!assignment.upgradeRequested) {
      return res.status(400).json({ error: "The applicant has not submitted an upgrade request yet." });
    }
    if (assignment.status !== "Pending_Mentor") {
      return res.status(409).json({ error: `This request is no longer awaiting mentor review. Current status: ${assignment.status}.` });
    }

    const notes = data.mentorNotes || "";
    if (!data.recommend && !notes) {
      return res.status(400).json({ error: "Explain which documents or details the graduate should correct." });
    }
    if (data.recommend && (!assignment.yearOneReportUrl || !assignment.yearTwoReportUrl ||
      await prisma.logbookEntry.count({ where: { applicationId: data.applicationId } }) < 2)) {
      return res.status(400).json({ error: "Both logbooks and both years of CPD activities must be submitted before recommending this upgrade." });
    }

    const [updated] = await prisma.mentorshipAssignment.updateManyAndReturn({
      where: {
        id: assignment.id,
        status: "Pending_Mentor",
        upgradeRequested: true,
        mentorRegistrationNumber: mentor.membershipId,
      },
      data: {
        mentorRecommended: data.recommend,
        mentorNotes: notes || null,
        ...(!data.recommend ? { adminNotes: null } : {}),
        // Every route — Associate (Not_Ready) included — goes through the
        // reviewer board before an Admin/Approver ever sees it. Skipping
        // straight to Pending_Admin_Review let an admin award Associate
        // status unilaterally with no committee review.
        status: data.recommend ? "Pending_Reviewer_Board" : "Correction_Required"
      }
    });
    if (!updated) return res.status(409).json({ error: "The upgrade status has changed. Refresh and try again." });

    if (data.recommend) return res.json(updated);

    const graduate = assignment.application.member;
    let notificationSent = false;
    try {
      await sendMail(
        graduate.email,
        mentorshipCorrectionEmail.id,
        mentorshipCorrectionEmailPayload(graduate.fullName, notes)
      );
      notificationSent = true;
    } catch (error) {
      console.error("Could not email mentorship corrections for application", data.applicationId, error instanceof Error ? error.message : error);
    }
    res.json({ ...updated, notificationSent });
  } catch (error) {
    console.error("Error submitting recommendation:", error);
    if (error instanceof z.ZodError) return res.status(400).json({ error: "Validation failed", details: error.issues });
    res.status(500).json({ error: "Failed to submit recommendation" });
  }
};

// NOTE: the legacy adminReviewUpgrade handler (PUT /upgrade/:applicationId/admin-review)
// was removed here — it let an Admin flip a mentorship upgrade straight to
// Approved/Rejected without any status check, bypassing the reviewer board and Head
// Reviewer forwarding step entirely. It was unused by the frontend; the sanctioned path
// is adminController's approveMentorshipUpgrade / flagMentorshipForCorrection.
