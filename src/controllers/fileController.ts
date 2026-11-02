import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { prisma } from '../config/db';
import { objectStorage, DEFAULT_BUCKET } from '../config/storage';
import { v4 as uuidv4 } from 'uuid';
import { isTeacherOwnerOfApplication } from '../utils/teacherAccess';

// 1. Secure Binary Upload - Writes the raw buffer to the selected private storage provider.
export async function uploadFile(req: AuthenticatedRequest, res: Response) {
  if (!req.file || !req.user) {
    return res.status(400).json({ error: 'Access Denied. Active session or file payload is missing.' });
  }

  const { applicationId, documentType } = req.body;
  if (!applicationId || !documentType) {
    return res.status(400).json({ error: 'Missing required parameters: applicationId and documentType.' });
  }

  const file = req.file;
  const uniqueName = `${documentType}_${Date.now()}_${file.originalname.replace(/\s+/g, '_')}`;
  const filePath = `applications/${applicationId}/${uniqueName}`;

  try {
    // A. Enforce security check: Is the authenticated user the owner of this application?
    const app = await prisma.application.findUnique({
      where: { id: applicationId },
      select: { memberId: true, status: true }
    });

    if (!app) {
      return res.status(404).json({ error: 'Referenced application record does not exist.' });
    }

    const isOwner = app.memberId === req.user.id;
    let isAssignedMentor = false;

    // Checked against the member's live systemRole, not req.user.role from the JWT — that
    // claim is baked in at login time and would stay stale (e.g. still "Standard") for a
    // member promoted to Mentor mid-session, wrongly denying them here until they re-login.
    if (documentType === 'MentorRecommendation') {
      const [mentorship, member] = await Promise.all([
        prisma.mentorshipAssignment.findUnique({ where: { applicationId } }),
        prisma.member.findUnique({ where: { id: req.user.id }, select: { membershipId: true, systemRole: true } }),
      ]);
      if (mentorship && member?.systemRole === 'Mentor' && mentorship.mentorRegistrationNumber === member.membershipId) {
        isAssignedMentor = true;
      }
    }

    const isTeacherOwner = req.user.role.toLowerCase() === 'teacher' && await isTeacherOwnerOfApplication(req.user.email, applicationId);
    const isAuthorized = isOwner || req.user.role.toLowerCase() === 'admin' || isTeacherOwner || isAssignedMentor;
    if (!isAuthorized) {
      return res.status(403).json({ error: 'Access Denied. You are not authorized to upload files for this profile.' });
    }

    // A2. A document uploaded outside the normal review flow (e.g. a bulk-imported member
    // backfilling a missing document after their Application was already Approved) is locked
    // immediately and can never be replaced through this endpoint again.
    const existingDoc = await prisma.uploadedDocument.findFirst({
      where: { applicationId, documentType },
      select: { isLocked: true }
    });
    if (existingDoc?.isLocked) {
      return res.status(403).json({ error: 'This document is locked and cannot be replaced. Contact the administrator if a correction is needed.' });
    }

    // B. Upload to the configured private storage provider.
    const { data: storageData, error: storageError } = await objectStorage.storage
      .from(DEFAULT_BUCKET)
      .upload(filePath, file.buffer, {
        contentType: file.mimetype,
        cacheControl: '3600',
        upsert: true
      });

    if (storageError) {
      console.error('[Storage Upload Error]:', storageError.message);
      return res.status(500).json({ error: `Private file storage pipeline failure: ${storageError.message}` });
    }

    // C. Retrieve version count for historical tracking of corrections
    const count = await prisma.documentVersion.count({
      where: { applicationId, documentType }
    });
    const nextVersion = count + 1;

    const documentId = uuidv4();

    // D. Write to database using an atomic transaction
    const transactionOperations: any[] = [
      prisma.uploadedDocument.deleteMany({
        where: { applicationId, documentType }
      }),
      prisma.uploadedDocument.create({
        data: {
          id: documentId,
          applicationId,
          documentType,
          fileName: file.originalname,
          fileUrl: filePath,
          fileSizeBytes: file.size,
          // Approved applications never go through reviewer verification again, so a
          // document uploaded at this point (e.g. an imported member backfilling one
          // missing from the roster import) is final the moment it lands.
          isLocked: app.status === 'Approved'
        }
      }),
      prisma.documentVersion.create({
        data: {
          applicationId,
          documentType,
          fileName: file.originalname,
          fileUrl: filePath,
          fileSizeBytes: file.size,
          versionNumber: nextVersion,
          uploadedByEmail: req.user.email
        }
      })
    ];

    // D. Determine if this document is a payment proof. Two ways in:
    //    1. The uploaded `documentType` IS a DocumentType code directly (e.g. the generic
    //       "payment" code sent by the manual-proof-upload option in the payment dialog) —
    //       checked regardless of whether the category's own checklist lists it, since that
    //       upload path is independent of any specific category's required-document wording.
    //    2. Each category document is stored as {name, typeCode}. The uploaded `documentType` is
    //       the sanitized name key (e.g. "proof_of_momo_payment" from "Proof of MoMo Payment").
    //       We match it against the category docs, find the typeCode, then check DocumentType.isPaymentProof.
    let isPayment = false;

    const appWithCat = await prisma.application.findUnique({
      where: { id: applicationId },
      include: { category: true }
    });

    const directType = await prisma.documentType.findUnique({ where: { code: documentType } });
    if (directType?.isPaymentProof) {
      isPayment = true;
    } else if (appWithCat?.category) {
      const reqDocs = (appWithCat.category.requiredDocuments as any[]) || [];
      const optDocs = (appWithCat.category.optionalDocuments as any[]) || [];
      const allCatDocs = [...reqDocs, ...optDocs];

      // Find the category document entry matching the uploaded documentType key
      const matched = allCatDocs.find((d: { name: string; typeCode: string }) => {
        if (!d?.name || !d?.typeCode) return false;
        const sanitizedName = d.name.toLowerCase().replace(/[^a-z0-9]/g, '_');
        return sanitizedName === documentType || d.typeCode === documentType;
      });

      if (matched?.typeCode) {
        const bucketDef = await prisma.documentType.findUnique({ where: { code: matched.typeCode } });
        isPayment = !!(bucketDef?.isPaymentProof);
      }
    }

    // Skip entirely if the Processing Fee is already Paid (e.g. through the in-app
    // Mobile Money gateway flow) — uploading a payment-proof document at that point
    // would otherwise create a redundant, confusing Pending_Verification duplicate.
    const alreadyPaidProcessingFee = isPayment
      ? await prisma.financialTransaction.findFirst({ where: { applicationId, txType: 'Processing_Fee', status: 'Paid' } })
      : null;

    if (isPayment && !alreadyPaidProcessingFee && appWithCat?.category && req.body.skipTransaction !== 'true' && appWithCat.category.processingFee && Number(appWithCat.category.processingFee) > 0) {
      const reference = req.body.transactionReference || `PAY-${applicationId.slice(0, 8)}-${Date.now()}`;

        transactionOperations.push(
          prisma.financialTransaction.deleteMany({
            where: { applicationId, txType: 'Processing_Fee', status: 'Pending_Verification' }
          })
        );

        transactionOperations.push(
          prisma.financialTransaction.create({
            data: {
              memberId: appWithCat.memberId,
              applicationId: applicationId,
              amount: appWithCat.category.processingFee,
              currency: (appWithCat.category.currency || 'RWF') as string,
              txType: 'Processing_Fee',
              // Never through our gateway — that path creates its own row directly in
              // paymentController.ts. Deliberately doesn't try to guess which rail (MoMo code,
              // bank transfer, cash) the member actually used.
              paymentMethod: 'Manual_Payment',
              transactionReference: reference,
              status: 'Pending_Verification',
              receiptUrl: documentId
            }
          })
        );
    }

    const [_, docRes] = await prisma.$transaction(transactionOperations);
      
    return res.status(200).json({
      message: 'Document successfully processed and locked in private storage.',
      document: docRes,
      version: nextVersion
    });
  } catch (error: any) {
    console.error('[File Controller Upload] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error cataloging document upload.' });
  }
}

export async function uploadProfilePhoto(req: AuthenticatedRequest, res: Response) {
  if (!req.file || !req.user) {
    return res.status(400).json({ error: 'Access Denied. Active session or file payload is missing.' });
  }

  const file = req.file;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
    return res.status(400).json({ error: 'Only images (JPEG/PNG/WEBP) are allowed for profile photos.' });
  }

  const uniqueName = `profile_${req.user.id}_${Date.now()}_${file.originalname.replace(/\s+/g, '_')}`;
  const filePath = `profiles/${req.user.id}/${uniqueName}`;

  try {
    const { data: storageData, error: storageError } = await objectStorage.storage
      .from(DEFAULT_BUCKET)
      .upload(filePath, file.buffer, {
        contentType: file.mimetype,
        cacheControl: '3600',
        upsert: true
      });

    if (storageError) {
      console.error('[Storage Upload Error]:', storageError.message);
      return res.status(500).json({ error: `Private file storage pipeline failure: ${storageError.message}` });
    }

    const updatedMember = await prisma.member.update({
      where: { id: req.user.id },
      data: { profilePhotoUrl: filePath },
      select: { profilePhotoUrl: true }
    });

    return res.status(200).json({ 
      message: 'Profile photo updated successfully', 
      profilePhotoUrl: updatedMember.profilePhotoUrl 
    });
  } catch (error: any) {
    console.error('[Upload Profile Photo Error]:', error.message);
    return res.status(500).json({ error: 'Internal server error while uploading profile photo.' });
  }
}

// 2. Secure Private Download - Reads raw buffer from self-hosted storage and streams it directly to browser
export async function downloadFile(req: AuthenticatedRequest, res: Response) {
  if (!req.user) {
    return res.status(401).json({ error: 'Access Denied. Active session required.' });
  }

  const { fileId } = req.params;

  try {
    // A. Fetch document pointer from database
    const doc = await prisma.uploadedDocument.findUnique({
      where: { id: fileId },
      include: { application: { select: { memberId: true } } }
    });

    if (!doc) {
      return res.status(404).json({ error: 'Document record not found in registry database.' });
    }

    // B. Validate role permission mapping
    const isOwner = doc.application.memberId === req.user.id;
    
    let isAssignedMentor = false;
    {
      // Live systemRole check — see uploadFile for why req.user.role (the JWT claim) isn't
      // trusted for this.
      const [mentorship, member] = await Promise.all([
        prisma.mentorshipAssignment.findUnique({ where: { applicationId: doc.applicationId } }),
        prisma.member.findUnique({ where: { id: req.user.id }, select: { membershipId: true, systemRole: true } }),
      ]);
      if (mentorship && member?.systemRole === 'Mentor' && mentorship.mentorRegistrationNumber === member.membershipId) {
        isAssignedMentor = true;
      }
    }

    const isTeacherOwner = req.user.role.toLowerCase() === 'teacher' && await isTeacherOwnerOfApplication(req.user.email, doc.applicationId);
    const isAuthorized = isOwner
      || ['admin', 'admin_assistant', 'reviewer', 'head_reviewer', 'approver', 'finance'].includes(req.user.role.toLowerCase())
      || isTeacherOwner
      || isAssignedMentor;

    if (!isAuthorized) {
      return res.status(403).json({ error: 'Access Denied. You do not have permissions to read this document.' });
    }

    // C. Download the raw binary stream from private bucket
    const { data, error } = await objectStorage.storage
      .from(DEFAULT_BUCKET)
      .download(doc.fileUrl);

    if (error || !data) {
      const notFound = (error as any)?.statusCode === '404' || (error as any)?.status === 400;
      console.error('[Storage Download Error]:', doc.fileUrl, error?.message);
      if (notFound) {
        return res.status(404).json({ error: 'This document was not found in storage. It may not have been uploaded successfully.' });
      }
      return res.status(500).json({ error: 'Unable to stream binary object from private storage.' });
    }

    // D. Read response data into node buffer
    const arrayBuffer = await data.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // E. Map Content-Type based on extension for browser rendering
    let contentType = 'application/octet-stream';
    if (doc.fileName.toLowerCase().endsWith('.pdf')) contentType = 'application/pdf';
    else if (doc.fileName.toLowerCase().endsWith('.png')) contentType = 'image/png';
    else if (doc.fileName.toLowerCase().endsWith('.jpg') || doc.fileName.toLowerCase().endsWith('.jpeg')) contentType = 'image/jpeg';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `inline; filename="${doc.fileName}"`);
    return res.send(buffer);
  } catch (error: any) {
    console.error('[File Controller Download] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error streaming document buffer.' });
  }
}

// 3. Delete File by Type
export async function deleteFileByType(req: AuthenticatedRequest, res: Response) {
  if (!req.user) {
    return res.status(401).json({ error: 'Access Denied. Active session required.' });
  }

  const { applicationId, documentType } = req.params;

  try {
    const app = await prisma.application.findUnique({
      where: { id: applicationId },
      select: { memberId: true }
    });

    if (!app) {
      return res.status(404).json({ error: 'Application not found.' });
    }

    const isOwner = app.memberId === req.user.id;
    let isAssignedMentor = false;

    if (documentType === 'MentorRecommendation') {
      // Live systemRole check — see uploadFile for why req.user.role (the JWT claim) isn't
      // trusted for this.
      const [mentorship, member] = await Promise.all([
        prisma.mentorshipAssignment.findUnique({ where: { applicationId } }),
        prisma.member.findUnique({ where: { id: req.user.id }, select: { membershipId: true, systemRole: true } }),
      ]);
      if (mentorship && member?.systemRole === 'Mentor' && mentorship.mentorRegistrationNumber === member.membershipId) {
        isAssignedMentor = true;
      }
    }

    const isTeacherOwner = req.user.role.toLowerCase() === 'teacher' && await isTeacherOwnerOfApplication(req.user.email, applicationId);
    const isAuthorized = isOwner || req.user.role.toLowerCase() === 'admin' || isTeacherOwner || isAssignedMentor;
    if (!isAuthorized) {
      return res.status(403).json({ error: 'Access Denied.' });
    }

    const doc = await prisma.uploadedDocument.findFirst({
      where: { applicationId, documentType }
    });

    if (doc?.isLocked) {
      return res.status(403).json({ error: 'This document is locked and cannot be removed. Contact the administrator if a correction is needed.' });
    }

    if (doc) {
      const { error } = await objectStorage.storage.from(DEFAULT_BUCKET).remove([doc.fileUrl]);
      if (error) {
        console.error('[Storage Delete Error]:', error.message);
        return res.status(500).json({ error: 'Unable to remove the document from private storage. Please try again.' });
      }
      await prisma.uploadedDocument.delete({
        where: { id: doc.id }
      });
    }

    return res.status(200).json({ message: 'Document removed successfully.' });
  } catch (error: any) {
    console.error('[File Controller Delete] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error deleting document.' });
  }
}

export async function downloadByUrl(req: AuthenticatedRequest, res: Response) {
  if (!req.user) {
    return res.status(401).json({ error: 'Access Denied. Active session required.' });
  }

  const { url } = req.query;

  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid url query parameter.' });
  }

  try {
    // Storage paths for application-scoped documents (uploaded documents,
    // logbook entries, annual reports, recommendation letters) follow the
    // convention `applications/{applicationId}/...`. Enforce the same
    // ownership/mentor/staff authorization used by downloadFile for these —
    // other prefixes (e.g. `profiles/{userId}/...`) are intentionally left
    // as-is since they're already scoped to viewer-agnostic public assets.
    const applicationMatch = url.match(/^applications\/([0-9a-fA-F-]{36})\//);
    if (applicationMatch) {
      const applicationId = applicationMatch[1];
      const app = await prisma.application.findUnique({
        where: { id: applicationId },
        select: { memberId: true }
      });

      if (app) {
        const isOwner = app.memberId === req.user.id;

        let isAssignedMentor = false;
        {
          // Live systemRole check — see uploadFile for why req.user.role (the JWT claim) isn't
          // trusted for this.
          const [mentorship, member] = await Promise.all([
            prisma.mentorshipAssignment.findUnique({ where: { applicationId } }),
            prisma.member.findUnique({ where: { id: req.user.id }, select: { membershipId: true, systemRole: true } }),
          ]);
          if (mentorship && member?.systemRole === 'Mentor' && mentorship.mentorRegistrationNumber === member.membershipId) {
            isAssignedMentor = true;
          }
        }

        const isTeacherOwner = req.user.role.toLowerCase() === 'teacher' && await isTeacherOwnerOfApplication(req.user.email, applicationId);
        const isAuthorized = isOwner
          || ['admin', 'admin_assistant', 'reviewer', 'head_reviewer', 'approver', 'finance'].includes(req.user.role.toLowerCase())
          || isTeacherOwner
          || isAssignedMentor;

        if (!isAuthorized) {
          return res.status(403).json({ error: 'Access Denied. You do not have permissions to read this document.' });
        }
      }
    }

    // Profile Edit Request certificates (a supporting document attached to an education
    // entry a member proposes post-approval, before it's ever copied onto an EducationRecord)
    // are stored under `profile-edit-requests/{memberId}/...` — enforce the same owner-or-staff
    // check as the applications/ prefix above, instead of leaving this prefix unauthenticated.
    const profileEditMatch = url.match(/^profile-edit-requests\/([0-9a-fA-F-]{36})\//);
    if (profileEditMatch) {
      const ownerId = profileEditMatch[1];
      const isOwner = ownerId === req.user.id;
      // Teachers aren't reviewers of member profile-edit requests — that's outside their
      // registered-student scope, so 'teacher' is deliberately not in this staff list.
      const isStaff = ['admin', 'admin_assistant', 'reviewer', 'head_reviewer', 'approver', 'finance'].includes(req.user.role.toLowerCase());
      if (!isOwner && !isStaff) {
        return res.status(403).json({ error: 'Access Denied. You do not have permissions to read this document.' });
      }
    }

    const { data, error } = await objectStorage.storage
      .from(DEFAULT_BUCKET)
      .download(url);

    if (error || !data) {
      const notFound = (error as any)?.statusCode === '404' || (error as any)?.status === 400;
      console.error('[Storage Download Error]:', url, error?.message);
      if (notFound) {
        return res.status(404).json({ error: 'This document was not found in storage. It may not have been uploaded successfully.' });
      }
      return res.status(500).json({ error: 'Unable to stream binary object from private storage.' });
    }

    const arrayBuffer = await data.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    let contentType = 'application/octet-stream';
    if (url.toLowerCase().endsWith('.pdf')) contentType = 'application/pdf';
    else if (url.toLowerCase().endsWith('.png')) contentType = 'image/png';
    else if (url.toLowerCase().endsWith('.jpg') || url.toLowerCase().endsWith('.jpeg')) contentType = 'image/jpeg';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `inline; filename="${url.split('/').pop()}"`);
    return res.send(buffer);
  } catch (error: any) {
    console.error('[File Controller DownloadByUrl] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error streaming document buffer.' });
  }
}
