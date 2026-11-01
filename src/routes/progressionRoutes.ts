import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { requireRoles } from '../middleware/rbac';
import {
  getAPCStatus,
  registerAPC,
  gradeAPC,
  approveAPCGrade,
  awardAssociate,
  updateMemberProfile,
  getMentorshipProgress,
  getMentees,
  requestAPC,
  bulkScheduleApc
} from '../controllers/progressionController';

const router = Router();

/**
 * @openapi
 * /api/v1/progression/apc/status:
 *   get:
 *     summary: Retrieve APC scheduling and results progression records
 *     description: Returns the APC status array, dates, panel examiners, interview scores, and licensing status for the logged-in member.
 *     tags:
 *       - Progression & APC
 *     responses:
 *       200:
 *         description: Successfully fetched APC assessment history
 *       500:
 *         description: Internal server error
 */
router.get('/apc/status', requireAuth, getAPCStatus);

/**
 * @openapi
 * /api/v1/progression/apc/request:
 *   post:
 *     summary: Request an APC Upgrade (Graduate only)
 *     description: Creates a Requested assessment and its APC + Stamp Fee invoice. Payment must clear before scheduling.
 *     tags:
 *       - Progression & APC
 *     responses:
 *       201:
 *         description: APC Upgrade requested successfully
 *       500:
 *         description: Internal server error
 */
router.post('/apc/request', requireAuth, requestAPC);

/**
 * @openapi
 * /api/v1/progression/apc/register:
 *   post:
 *     summary: Schedule a new APC Board (Admin, Approver, or Admin Assistant)
 *     description: Assigns a candidate an assessment period (one month, or a month range) for their Assessment of Professional Competency. The exact date and time are confirmed separately by the Secretariat. APC + Stamp Fee and two membership years must be paid and verified first; otherwise returns 402 without scheduling.
 *     tags:
 *       - Progression & APC
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - applicationId
 *               - assessmentPeriodStart
 *             properties:
 *               applicationId:
 *                 type: string
 *                 format: uuid
 *               assessmentPeriodStart:
 *                 type: string
 *                 example: "2026-09"
 *               assessmentPeriodEnd:
 *                 type: string
 *                 example: "2026-10"
 *     responses:
 *       201:
 *         description: APC Board scheduled successfully
 *       400:
 *         description: Missing fields
 *       500:
 *         description: Internal server error
 */
router.post('/apc/register', requireAuth, requireRoles(['admin', 'approver', 'admin_assistant']), registerAPC);

/**
 * @openapi
 * /api/v1/progression/apc/grade:
 *   post:
 *     summary: Grade an APC Assessment — step 1 of 2 (stage the grade)
 *     description: Records a proposed pass/fail result, exam notes, and score, but does NOT apply anything yet — the assessment moves to Pending_Approval and the class upgrade, invoice, and results email are all held until an Admin/Approver confirms the grade via /apc/grade/approve.
 *     tags:
 *       - Progression & APC
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - assessmentId
 *               - status
 *             properties:
 *               assessmentId:
 *                 type: string
 *                 format: uuid
 *               status:
 *                 type: string
 *                 enum: [Attended, Passed, Failed, No Show]
 *                 example: Passed
 *               scorePercentage:
 *                 type: number
 *                 example: 82.50
 *               assessmentNotes:
 *                 type: string
 *                 example: "Demonstrated excellent competencies in cost planning and contract administration."
 *               stampFeePaid:
 *                 type: boolean
 *                 default: false
 *               licenseIssued:
 *                 type: boolean
 *                 default: false
 *     responses:
 *       200:
 *         description: Grade staged as Pending_Approval, awaiting confirmation
 *       400:
 *         description: Missing parameters or invalid status
 *       404:
 *         description: Assessment not found
 *       409:
 *         description: A grade is already staged and awaiting confirmation
 *       500:
 *         description: Internal server error
 */
router.post('/apc/grade', requireAuth, requireRoles(['admin', 'approver', 'admin_assistant']), gradeAPC);

/**
 * @openapi
 * /api/v1/progression/apc/grade/approve:
 *   post:
 *     summary: Confirm or reject a staged APC grade — step 2 of 2 (Admin/Approver only)
 *     description: Approving applies the staged grade for real — membership upgrade on Pass once the prepaid APC invoice is cleared (legacy unpaid invoices remain pending payment), and the results email is sent only now. Rejecting discards the staged grade and reverts the assessment to its pre-grading status so it can be re-graded.
 *     tags:
 *       - Progression & APC
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - assessmentId
 *               - decision
 *             properties:
 *               assessmentId:
 *                 type: string
 *                 format: uuid
 *               decision:
 *                 type: string
 *                 enum: [Approve, Reject]
 *               rejectionReason:
 *                 type: string
 *                 description: Only used when decision is Reject; stored on the record, never emailed to the candidate.
 *     responses:
 *       200:
 *         description: Grade confirmed and applied, or rejected and reverted
 *       400:
 *         description: Missing assessmentId or invalid decision
 *       404:
 *         description: Assessment not found
 *       409:
 *         description: No grade is currently awaiting confirmation for this assessment
 *       500:
 *         description: Internal server error
 */
router.post('/apc/grade/approve', requireAuth, requireRoles(['admin', 'approver']), approveAPCGrade);

/**
 * @openapi
 * /api/v1/progression/apc/bulk-schedule:
 *   post:
 *     summary: Bulk schedule APC assessments (Admin, Approver, or Admin Assistant)
 *     description: Schedule eligible paid candidates with a common assessment period. Unpaid candidates remain unscheduled with a per-candidate payment-required error. Returns 402 when no candidate is eligible.
 *     tags:
 *       - Progression & APC
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - applicationIds
 *               - assessmentPeriodStart
 *             properties:
 *               applicationIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: uuid
 *               assessmentPeriodStart:
 *                 type: string
 *                 example: "2026-09"
 *               assessmentPeriodEnd:
 *                 type: string
 *                 example: "2026-10"
 *     responses:
 *       200:
 *         description: Bulk scheduling completed
 *       400:
 *         description: Invalid parameters
 *       500:
 *         description: Internal server error
 */
router.post('/apc/bulk-schedule', requireAuth, requireRoles(['admin', 'approver', 'admin_assistant']), bulkScheduleApc);

/**
 * @openapi
 * /api/v1/progression/associate/award:
 *   post:
 *     summary: Award Associate class to a Graduate after 2-year mentorship (Admin only)
 *     description: Upgrades a Route 1 or Route 2 Graduate to Associate QS Technologist or Associate QS respectively, without requiring APC. Issues a new membership ID.
 *     tags:
 *       - Progression & APC
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - applicationId
 *             properties:
 *               applicationId:
 *                 type: string
 *                 format: uuid
 *     responses:
 *       200:
 *         description: Associate class awarded and new membership ID issued
 *       400:
 *         description: Invalid category or application state
 *       404:
 *         description: Application not found
 *       500:
 *         description: Internal server error
 */
router.post('/associate/award', requireAuth, requireRoles(['admin', 'approver']), awardAssociate);

/**
 * @openapi
 * /api/v1/progression/profile/update:
 *   patch:
 *     summary: Update member profile editable fields (Phase B)
 *     description: Enables members to update legal names post-approval. To prevent identity fraud, this triggers an instant, mandatory entry in the audit trail ledger.
 *     tags:
 *       - Progression & APC
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - fullName
 *             properties:
 *               fullName:
 *                 type: string
 *                 example: "Dieudonne I. Ibikoraneza"
 *     responses:
 *       200:
 *         description: Name updated. Security audit trail generated.
 *       400:
 *         description: Invalid parameters
 *       404:
 *         description: Profile not found
 *       500:
 *         description: Internal server error
 */
router.patch('/profile/update', requireAuth, updateMemberProfile);

/**
 * @openapi
 * /api/v1/progression/mentorship/progress:
 *   get:
 *     summary: Retrieve mentorship progress tracker for current member
 *     description: Returns the duration logs and status of active mentorship training assignments.
 *     tags:
 *       - Progression & APC
 *     responses:
 *       200:
 *         description: Mentorship progress parsed successfully
 *       500:
 *         description: Internal server error
 */
router.get('/mentorship/progress', requireAuth, getMentorshipProgress);

/**
 * @openapi
 * /api/v1/progression/mentees:
 *   get:
 *     summary: Retrieve list of mentees for the logged-in mentor
 *     tags:
 *       - Progression & APC
 *     responses:
 *       200:
 *         description: List of mentees retrieved successfully
 *       500:
 *         description: Internal server error
 */
// getMentees does its own live-DB systemRole check (not the JWT's role claim, which can be
// stale for a member promoted to Mentor mid-session) — no route-level role gate here.
router.get('/mentees', requireAuth, getMentees);

export default router;
