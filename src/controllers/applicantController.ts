import { normalizeMembershipId } from '../utils/membershipId';
import { PaymentError, withPaymentLock } from '../services/paymentCollection';
import { isProcessingFeeWaived, processingFeeClearanceWhere, processingFeeSubmissionWhere, requiredProcessingFeeAmount } from '../services/processingFeeEligibility';
import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { prisma } from '../config/db';
import { PracticeLocation, EntityType, Prisma } from '@prisma/client';
import { sendMail } from '../config/mailer';

// 1. Fetch complete application packet (including educations, documents, mentorships, and shareholders)
export async function getApplication(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied. Authenticated session required.' });

  try {
    const app = await prisma.application.findFirst({
      where: { memberId: req.user.id },
      include: {
        category: {
          select: {
            categoryName: true,
            categoryCode: true,
            processingFee: true,
            currency: true,
            annualRenewalFee: true,
            requiredDocuments: true,
            optionalDocuments: true
          }
        },
        educationRecords: true,
        employmentRecords: { orderBy: { startDate: 'desc' } },
        studentAssociation: true,
        firmShareholders: true,
        mentorshipAssignment: true,
        uploadedDocuments: {
          select: {
            id: true,
            documentType: true,
            fileName: true,
            uploadedAt: true,
            isLocked: true
          }
        },
        statusHistory: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          where: { newStatus: 'Correction_Required' },
          select: { reviewerNotes: true }
        },
        financialTransactions: {
          orderBy: { createdAt: 'desc' }
        },
        member: {
          select: {
            fullName: true,
            email: true,
            phoneNumber: true,
            dateOfBirth: true,
            gender: true,
            nationality: true,
            nationalIdOrPassport: true,
            residencyAddress: true,
            workAddress: true,
            yearsInProfession: true,
            countryOfOrigin: true,
            membershipClass: true,
            membershipId: true,
            profilePhotoUrl: true,
            membershipExpiresAt: true,
            systemRole: true,
            isFellow: true,
            isHonorary: true,
            honors: true,
            hasSeenOnboarding: true
          }
        }
      }
    });

    if (!app) {
      const member = await prisma.member.findUnique({
        where: { id: req.user.id },
        select: {
          fullName: true,
          email: true,
          phoneNumber: true,
          dateOfBirth: true,
          gender: true,
          nationality: true,
          nationalIdOrPassport: true,
          residencyAddress: true,
          workAddress: true,
          yearsInProfession: true,
          countryOfOrigin: true,
          membershipClass: true,
          membershipId: true,
          membershipExpiresAt: true,
          systemRole: true,
          isFellow: true,
          isHonorary: true,
          honors: true,
          profilePhotoUrl: true,
          hasSeenOnboarding: true
        }
      });
      const [memberLinkedEducation, memberLinkedEmployment] = await Promise.all([
        prisma.educationRecord.findMany({ where: { memberId: req.user.id }, orderBy: { startDate: 'desc' } }),
        prisma.employmentRecord.findMany({ where: { memberId: req.user.id }, orderBy: { startDate: 'desc' } })
      ]);
      return res.status(200).json({ profile: member, application: null, education: memberLinkedEducation, employment: memberLinkedEmployment, message: 'No active application draft found for this member.' });
    }

    let currentCategory = null;
    if (app.member?.membershipClass) {
      currentCategory = await prisma.membershipCategory.findFirst({
        where: { categoryName: app.member.membershipClass }
      });
    }

    const formattedApplication = {
      ...app,
      category_name: currentCategory?.categoryName || app.category.categoryName,
      category_code: currentCategory?.categoryCode || app.category.categoryCode,
      applied_category_code: app.category.categoryCode,
      applied_category_name: app.category.categoryName,
      processing_fee: requiredProcessingFeeAmount(app.category),
      currency: app.category.currency || 'RWF',
      first_year_fee: currentCategory?.annualRenewalFee ?? app.category.annualRenewalFee,
      annual_renewal_fee: currentCategory?.annualRenewalFee ?? app.category.annualRenewalFee,
      reviewerNotes: app.status === 'Correction_Required' && app.statusHistory?.length > 0 ? app.statusHistory[0].reviewerNotes : null,
      category: undefined,
      educationRecords: undefined,
      employmentRecords: undefined,
      studentAssociation: undefined,
      firmShareholders: undefined,
      mentorshipAssignment: undefined,
      uploadedDocuments: undefined,
      statusHistory: undefined,
      financialTransactions: undefined,
      member: undefined
    };

    let formattedMentorship = undefined;
    if (app.mentorshipAssignment) {
      formattedMentorship = {
        ...app.mentorshipAssignment,
        options: app.mentorshipAssignment.preferredMentors || [],
        preferredMentors: undefined
      };
    }

    const memberProfile = app.member;

    // Education/employment approved via a post-membership profile update
    // request are linked directly to the Member, not this Application.
    const [memberLinkedEducation, memberLinkedEmployment] = await Promise.all([
      prisma.educationRecord.findMany({ where: { memberId: req.user.id }, orderBy: { startDate: 'desc' } }),
      prisma.employmentRecord.findMany({ where: { memberId: req.user.id }, orderBy: { startDate: 'desc' } })
    ]);
    const allEducation = [...app.educationRecords, ...memberLinkedEducation];
    const allEmployment = [...app.employmentRecords, ...memberLinkedEmployment];

    const categoryDocs = [
      ...(Array.isArray(app.category.requiredDocuments) ? app.category.requiredDocuments as any[] : []),
      ...(Array.isArray(app.category.optionalDocuments) ? app.category.optionalDocuments as any[] : [])
    ];

    const typeCounts: Record<string, number> = {};
    const categoryDocsWithUid = categoryDocs.map(doc => {
      const base = doc.typeCode || (doc.name ? doc.name.toLowerCase().replace(/[^a-z0-9]/g, "_") : "unknown");
      typeCounts[base] = (typeCounts[base] || 0) + 1;
      const uid = typeCounts[base] > 1 ? `${base}_${typeCounts[base]}` : base;
      return { ...doc, uid };
    });

    const mappedDocuments = app.uploadedDocuments.map((doc: any) => {
      let docName = doc.documentType;
      const matched = categoryDocsWithUid.find(c => c.uid === doc.documentType);
      if (matched && matched.name) {
        docName = matched.name;
      }
      return {
        ...doc,
        documentName: docName
      };
    });

    return res.status(200).json({
      profile: memberProfile,
      application: formattedApplication,
      education: allEducation,
      employment: allEmployment,
      studentAssociation: app.studentAssociation,
      shareholders: app.firmShareholders,
      mentorship: formattedMentorship,
      documents: mappedDocuments,
      financialTransactions: app.financialTransactions
    });
  } catch (error: any) {
    console.error('[Get Application] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error while fetching application details.' });
  }
}

// 2. Upsert Application (Draft Auto-Saver & Phase B Lock Policy Enforcer)
export async function createOrUpdateApplication(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied. Authenticated session required.' });

  const {
    practiceLocation,
    entityType,
    categoryId,
    fullName,
    phoneNumber,
    dob,
    gender,
    nationality,
    nationalIdOrPassport,
    residencyAddress,
    workAddress,
    yearsInProfession,
    countryOfOrigin,
    firmName,
    firmAddress,
    firmContactRegistrationNumber,
    firmContactResidence,
    firmMainBusinessActivity,
    firmCountryOfIncorporation,
    firmPrincipalPlaceOfBusiness,
    agreedToMentorshipIntent,
    hasNoEmployment,
    agreedToDeclarations,
    competenceSummary,
    studentAssociation,
    currentStep
  } = req.body;

  if (!practiceLocation || !entityType || !categoryId) {
    return res.status(400).json({ error: 'Missing mandatory registration classifiers: location, entity type, and category.' });
  }

  // categoryId is a UUID foreign key. Reject anything that isn't a well-formed UUID
  // up front so it never reaches Postgres as an invalid ::uuid cast (which surfaces
  // as an opaque "Raw query failed / InvalidInputValue" 500 instead of a 400).
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(String(categoryId))) {
    return res.status(400).json({ error: 'Invalid membership category reference. Please re-select your category and try again.' });
  }

  try {
    if (entityType === 'Individual') {
      const category = await prisma.membershipCategory.findUnique({ where: { id: categoryId } });
      if (!category) {
        return res.status(400).json({ error: 'The selected membership category could not be found.' });
      }
      // Rwandan individuals enter through the two graduate routes; non-Rwandan
      // individuals apply directly as Technologist or Professional.
      const allowedCodes = practiceLocation === 'Non_Rwandan'
        ? ['F-TcQS', 'F-PrQS']
        : ['GrQST', 'GrQS'];
      if (!allowedCodes.includes(category.categoryCode)) {
        return res.status(400).json({
          error: practiceLocation === 'Non_Rwandan'
            ? 'Non-Rwandan individual applications are accepted only for the Technologist or Professional categories.'
            : 'Individual applications are currently accepted only for Graduate QS or Graduate QS Technologist.'
        });
      }
    }

    const existingApp = await prisma.application.findFirst({
      where: { memberId: req.user.id }
    });

    // Update member profile fields
    const memberUpdateData: any = { updatedAt: new Date() };
    if (fullName) memberUpdateData.fullName = fullName;
    if (phoneNumber) memberUpdateData.phoneNumber = phoneNumber;
    if (dob) memberUpdateData.dateOfBirth = new Date(dob);
    if (gender) memberUpdateData.gender = gender;
    if (nationality) memberUpdateData.nationality = nationality;
    if (nationalIdOrPassport) memberUpdateData.nationalIdOrPassport = nationalIdOrPassport;
    if (residencyAddress) memberUpdateData.residencyAddress = residencyAddress;
    if (workAddress) memberUpdateData.workAddress = workAddress;
    if (yearsInProfession !== undefined && yearsInProfession !== null && yearsInProfession !== '') {
      memberUpdateData.yearsInProfession = parseInt(String(yearsInProfession), 10);
    }
    if (countryOfOrigin) memberUpdateData.countryOfOrigin = countryOfOrigin;

    await prisma.member.update({
      where: { id: req.user.id },
      data: memberUpdateData
    });

    if (existingApp) {
      const updatedApp = await withPaymentLock(req.user.id, async tx => {
        const current = await tx.application.findUniqueOrThrow({ where: { id: existingApp.id } });
        const changingCategory = current.categoryId !== categoryId || current.practiceLocation !== practiceLocation || current.entityType !== entityType;
        if (changingCategory) {
          const unresolved = await tx.financialTransaction.findFirst({ where: { applicationId: current.id, status: 'Pending_Verification' } });
          if (unresolved) throw new PaymentError('A payment is awaiting confirmation or verification. Resolve it before changing registration categories.');
        }
        if (current.status === 'Approved') {
          if (
            current.practiceLocation !== practiceLocation ||
            current.entityType !== entityType ||
            current.categoryId !== categoryId
          ) {
            throw new PaymentError('You cannot alter registration categories or entity scopes after approval.', 400);
          }
        }

        const transactions: any[] = [
          tx.application.update({
            where: { id: current.id },
            data: {
              practiceLocation: practiceLocation as PracticeLocation,
              entityType: entityType as EntityType,
              categoryId,
              firmName,
              firmAddress,
              firmContactRegistrationNumber,
              firmContactResidence,
              firmMainBusinessActivity,
              firmCountryOfIncorporation,
              firmPrincipalPlaceOfBusiness,
              agreedToMentorshipIntent: agreedToMentorshipIntent ?? current.agreedToMentorshipIntent,
              hasNoEmployment: hasNoEmployment ?? current.hasNoEmployment,
              agreedToDeclarations: agreedToDeclarations ?? current.agreedToDeclarations,
              competenceSummary: competenceSummary ?? current.competenceSummary,
              currentStep: currentStep !== undefined ? currentStep : current.currentStep,
              updatedAt: new Date()
            }
          })
        ];

        if (current.status === 'Approved') {
          transactions.push(
            tx.auditLog.create({
              data: {
                memberId: req.user!.id,
                actionByEmail: req.user!.email,
                actionType: 'PHASE_B_EDIT',
                details: 'Approved member updated dynamic employer profile records.'
              }
            })
          );
        }

        if (studentAssociation && studentAssociation.associationName) {
          transactions.push(
            tx.studentAssociationRecord.upsert({
              where: { applicationId: current.id },
              update: {
                associationName: studentAssociation.associationName,
                membershipNumber: studentAssociation.membershipNumber,
                registrationDate: new Date(studentAssociation.registrationDate),
                activeYears: parseInt(String(studentAssociation.activeYears), 10) || 0
              },
              create: {
                applicationId: current.id,
                associationName: studentAssociation.associationName,
                membershipNumber: studentAssociation.membershipNumber,
                registrationDate: new Date(studentAssociation.registrationDate),
                activeYears: parseInt(String(studentAssociation.activeYears), 10) || 0
              }
            })
          );
        }

        const [saved] = await Promise.all(transactions);
        return saved;
      });

      return res.status(200).json({ 
        message: 'Application draft successfully auto-saved.', 
        application: updatedApp 
      });
    }

    // Create fresh Application Draft. The unique constraint on memberId is the real
    // guard against a member ending up with two rows (e.g. two auto-saves racing on
    // the very first save, both seeing existingApp === null) — if we lose that race,
    // fall back to updating the row the other request just inserted instead of 500ing.
    let newApp;
    try {
      newApp = await prisma.application.create({
        data: {
          memberId: req.user.id,
          practiceLocation: practiceLocation as PracticeLocation,
          entityType: entityType as EntityType,
          categoryId,
          firmName,
          firmAddress,
          firmContactRegistrationNumber,
          firmContactResidence,
          firmMainBusinessActivity,
          firmCountryOfIncorporation,
          firmPrincipalPlaceOfBusiness,
          agreedToMentorshipIntent: agreedToMentorshipIntent || false,
          hasNoEmployment: hasNoEmployment || false,
          agreedToDeclarations: agreedToDeclarations || false,
          competenceSummary: competenceSummary || null,
          currentStep: currentStep || 0,
          status: 'Draft'
        }
      });
    } catch (createErr: any) {
      if (createErr instanceof Prisma.PrismaClientKnownRequestError && createErr.code === 'P2002') {
        newApp = await prisma.application.update({
          where: { memberId: req.user.id },
          data: {
            practiceLocation: practiceLocation as PracticeLocation,
            entityType: entityType as EntityType,
            categoryId,
            firmName,
            firmAddress,
            firmContactRegistrationNumber,
            firmContactResidence,
            firmMainBusinessActivity,
            firmCountryOfIncorporation,
            firmPrincipalPlaceOfBusiness,
            agreedToMentorshipIntent: agreedToMentorshipIntent || false,
            hasNoEmployment: hasNoEmployment || false,
            agreedToDeclarations: agreedToDeclarations || false,
            competenceSummary: competenceSummary || null,
            currentStep: currentStep || 0,
            updatedAt: new Date()
          }
        });
      } else {
        throw createErr;
      }
    }

    if (studentAssociation && studentAssociation.associationName) {
      await prisma.studentAssociationRecord.create({
        data: {
          applicationId: newApp.id,
          associationName: studentAssociation.associationName,
          membershipNumber: studentAssociation.membershipNumber,
          registrationDate: new Date(studentAssociation.registrationDate),
          activeYears: parseInt(String(studentAssociation.activeYears), 10) || 0
        }
      });
    }

    return res.status(201).json({ 
      message: 'Application initialized as Draft.', 
      application: newApp 
    });
  } catch (error: any) {
    if (error instanceof PaymentError) return res.status(error.status).json({ error: error.message });
    console.error('[Upsert Application] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error auto-saving application draft.' });
  }
}

// 3. Upsert Student Association
export async function upsertStudentAssociation(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied.' });

  const { applicationId, associationName, membershipNumber, registrationDate, activeYears } = req.body;
  if (!applicationId || !associationName || !membershipNumber || !registrationDate || activeYears === undefined) {
    return res.status(400).json({ error: 'Missing student association parameters.' });
  }

  try {
    const record = await prisma.studentAssociationRecord.upsert({
      where: { applicationId },
      update: {
        associationName,
        membershipNumber,
        registrationDate: new Date(registrationDate),
        activeYears: parseInt(activeYears, 10)
      },
      create: {
        applicationId,
        associationName,
        membershipNumber,
        registrationDate: new Date(registrationDate),
        activeYears: parseInt(activeYears, 10)
      }
    });
    return res.status(200).json({ message: 'Student association saved', studentAssociation: record });
  } catch (error: any) {
    console.error('[Upsert Student Association] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error saving student association.' });
  }
}

// 4. Upsert Shareholders - Bulk loads and checks for 100.00% exact shareholdings
export async function upsertShareholders(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied. Authenticated session required.' });

  const { applicationId, shareholders } = req.body;
  if (!applicationId || !Array.isArray(shareholders) || shareholders.length === 0) {
    return res.status(400).json({ error: 'Missing applicationId or invalid shareholders payload list.' });
  }

  let totalShares = 0;
  for (const s of shareholders) {
    const percentage = parseFloat(s.shareholdingPercentage);
    if (isNaN(percentage) || percentage <= 0 || percentage > 100) {
      return res.status(400).json({ error: 'Invalid shareholding percentage. Percentage per partner must be between 0% and 100%.' });
    }
    totalShares += percentage;
  }

  const roundedSum = Math.round(totalShares * 100) / 100;
  if (roundedSum < 99.9 || roundedSum > 100.1) {
    return res.status(400).json({
      error: `Compliance Validation Violation: Total firm shareholding must sum to around 100%. Sum currently calculated: ${roundedSum}%`
    });
  }

  try {
    const creationData = shareholders.map(s => ({
      applicationId,
      fullName: s.fullName,
      email: s.email,
      phoneNumber: s.phoneNumber,
      citizenship: s.citizenship || 'Rwandan',
      shareholdingPercentage: s.shareholdingPercentage,
      riqsMembershipId: s.riqsMembershipId ? normalizeMembershipId(s.riqsMembershipId) : null
    }));

    await prisma.$transaction([
      prisma.firmShareholder.deleteMany({
        where: { applicationId }
      }),
      prisma.firmShareholder.createMany({
        data: creationData
      })
    ]);

    return res.status(200).json({ message: 'Firm shareholder percentages successfully verified and locked.' });
  } catch (error: any) {
    console.error('[Upsert Shareholders] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error while verifying shareholder records.' });
  }
}

// 4. Submit Application - Finalizes and locks Phase A drafts, entering the Reviewer Queue
export async function submitApplication(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Access Denied. Authenticated session required.' });

  const { applicationId } = req.body;
  if (!applicationId) {
    return res.status(400).json({ error: 'Missing applicationId in submission request.' });
  }

  try {
    const existingApp = await prisma.application.findFirst({
      where: {
        id: applicationId,
        memberId: req.user.id,
        status: { in: ['Draft', 'Correction_Required'] }
      },
      include: { category: true }
    });

    if (!existingApp) {
      return res.status(400).json({ error: 'Invalid submission request. Application is not in Draft or Correction state.' });
    }

    const isRoute3Or4 = isProcessingFeeWaived(existingApp.category);

    // Processing-Fee Payment Gate — categories that owe a processing fee must pay it
    // (via the member-initiated Mobile Money flow, see paymentController.initiateProcessingFeePayment)
    // before submission is allowed to proceed. The Route 3/4 waiver below is the one exception.
    const processingFeeAmount = requiredProcessingFeeAmount(existingApp.category);
    if (processingFeeAmount > 0) {
      // Must match the CURRENT category's fee — if the member switched categories (e.g. a
      // Firm changing size tier) after paying for a cheaper one, that older payment doesn't
      // cover this category and shouldn't waive the gate.
      //
      // Only uploaded manual receipts may await staff verification at submission.
      // An initiated gateway payment remains unpaid until the provider confirms it.
      const clearedFee = await prisma.financialTransaction.findFirst({
        where: processingFeeSubmissionWhere(applicationId, processingFeeAmount, existingApp.category.currency || 'RWF')
      });
      if (!clearedFee) {
        return res.status(402).json({
          error: 'Processing fee payment is required before this application can be submitted.',
          code: 'PAYMENT_REQUIRED'
        });
      }
    }

    // Route 3/4 Fee Bypass Logic
    if (isRoute3Or4) {
      const existingFee = await prisma.financialTransaction.findFirst({
        where: { applicationId, txType: 'Processing_Fee' }
      });
      if (!existingFee) {
        await prisma.financialTransaction.create({
          data: {
            memberId: existingApp.memberId,
            applicationId: applicationId,
            amount: 0,
            currency: 'RWF',
            txType: 'Processing_Fee',
            transactionReference: `AUTO-WAIVED-${Date.now()}`,
            status: 'Paid'
          }
        });
      }
    }

    const result = await finalizeApplicationSubmission(applicationId);
    return res.status(200).json(result);
  } catch (error: any) {
    if (error.status === 409) return res.status(409).json({ error: error.message });
    console.error('[Submit Application] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error locking application.' });
  }
}

// Shared by applicant submission and gateway confirmation. Submission goes to the Secretariat
// when the reviewers have yet to receive the application or the current fee still needs clearance.
// Idempotent: a second call after the application has already left Draft/Correction_Required
// is a safe no-op, since payment confirmation can race the member's own poll.
export async function finalizeApplicationSubmission(applicationId: string) {
  const existingApp = await prisma.application.findUnique({
    where: { id: applicationId },
    include: {
      category: true,
      member: { select: { id: true, fullName: true, email: true } }
    }
  });

  if (!existingApp || !existingApp.member) {
    return { message: 'Application not found.', application: null, alreadyFinalized: true };
  }

  if (!existingApp.status || !['Draft', 'Correction_Required'].includes(existingApp.status)) {
    return { message: 'Application already submitted.', application: existingApp, alreadyFinalized: true };
  }

  const applicantUserId = existingApp.memberId;
  const applicantUserEmail = existingApp.member.email;

  try {
    // Mentor Auto-Assignment Logic
    let mentorship = await prisma.mentorshipAssignment.findUnique({
      where: { applicationId }
    });

    // If it's a Graduate application and they didn't provide a mentorship plan, create an empty one
    const isGraduate = existingApp.category && existingApp.entityType === 'Individual' && existingApp.category.categoryName.toLowerCase().includes('graduate');
    if (!mentorship && isGraduate) {
      mentorship = await prisma.mentorshipAssignment.create({
        data: { applicationId, preferredMentors: [], isSelfAssigned: false, requestedInstitutionalAssignment: true }
      });
    }

      if (mentorship) {
        let assignedMentor: any = null;
        let wasPreferredMentorAssigned = false;
  
        // 1. Check preferred mentors if provided
        if (mentorship.preferredMentors && Array.isArray(mentorship.preferredMentors)) {
          for (const pref of mentorship.preferredMentors as any[]) {
            if (pref.regNumber) {
              const currentLoad = await prisma.mentorshipAssignment.count({
                where: { mentorRegistrationNumber: pref.regNumber }
              });
              if (currentLoad < 5) {
                assignedMentor = {
                  regNumber: pref.regNumber,
                  name: pref.name || null,
                  contact: pref.contact || null
                };
                wasPreferredMentorAssigned = true;
                break;
              }
            }
          }
        }

      // 2. Fallback: Auto-assign if no preferences were available
      if (!assignedMentor) {
        const potentialMentors = await prisma.member.findMany({
          where: { systemRole: 'Mentor', membershipId: { not: null } }
        });

        for (const mentor of potentialMentors) {
          const currentLoad = await prisma.mentorshipAssignment.count({
            where: { mentorRegistrationNumber: mentor.membershipId }
          });
          if (currentLoad < 5) {
            assignedMentor = {
              regNumber: mentor.membershipId,
              name: mentor.fullName,
              contact: mentor.phoneNumber || mentor.email
            };
            break;
          }
        }
      }

        // Update mentorship record with final assignment
        if (assignedMentor) {
          await prisma.mentorshipAssignment.update({
            where: { id: mentorship.id },
            data: {
              mentorRegistrationNumber: assignedMentor.regNumber,
              mentorName: assignedMentor.name,
              mentorContact: assignedMentor.contact,
              isSelfAssigned: wasPreferredMentorAssigned
            }
          });
        }
    }

    const wasReturnedForCorrection = existingApp.status === 'Correction_Required';
    const submissionTime = new Date();

    const submission = await prisma.$transaction(async (tx) => {
      const where = { id: applicationId, status: existingApp.status, categoryId: existingApp.categoryId };
      const timestamps = { submittedAt: submissionTime, updatedAt: submissionTime };
      let submissionStatus: 'Pending' | 'Under_Review' = 'Pending';

      if (wasReturnedForCorrection) {
        const correction = await tx.applicationStatusHistory.findFirst({
          where: { applicationId, newStatus: 'Correction_Required' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { oldStatus: true }
        });
        if (correction?.oldStatus === 'Under_Review') {
          const returned = await tx.application.updateMany({
            where: { ...where, ...processingFeeClearanceWhere(existingApp.category) },
            data: { ...timestamps, status: 'Under_Review' }
          });
          if (returned.count) submissionStatus = 'Under_Review';
        }
      }

      if (submissionStatus === 'Pending') {
        const submitted = await tx.application.updateMany({ where, data: { ...timestamps, status: 'Pending' } });
        if (!submitted.count) return null;
      }

      if (wasReturnedForCorrection) {
        // A correction starts a new review round; previous reviewer notes
        // must not count toward the new assessment.
        await tx.applicationReview.deleteMany({ where: { applicationId } });
      }

      await tx.applicationStatusHistory.create({
        data: {
          applicationId,
          changedByEmail: applicantUserEmail,
          oldStatus: existingApp.status,
          newStatus: submissionStatus,
          reviewerNotes: null
        }
      });

      await tx.auditLog.create({
        data: {
          memberId: applicantUserId,
          actionByEmail: applicantUserEmail,
          actionType: submissionStatus === 'Under_Review'
            ? 'APPLICATION_RESUBMITTED_TO_REVIEWERS'
            : 'APPLICATION_SUBMITTED',
          details: submissionStatus === 'Under_Review'
            ? `Corrected application resubmitted directly to the reviewer committee for category: ${existingApp.category?.categoryName || 'Unknown'}.`
            : `Application submitted to the Secretariat for category: ${existingApp.category?.categoryName || 'Unknown'}.`
        }
      });

      return { application: await tx.application.findUniqueOrThrow({ where: { id: applicationId } }), submissionStatus };
    });

    if (!submission) {
      const current = await prisma.application.findUnique({ where: { id: applicationId } });
      if (current?.status && !['Draft', 'Correction_Required'].includes(current.status)) {
        return { message: 'Application already submitted.', application: current, alreadyFinalized: true };
      }
      throw Object.assign(new Error('The application changed. Refresh to see its current status.'), { status: 409 });
    }

    const returnedToReviewers = submission.submissionStatus === 'Under_Review';
    const notificationTemplate = returnedToReviewers
      ? 'applicationResubmitted'
      : 'applicationSubmitted';
    try {
      await sendMail(applicantUserEmail, notificationTemplate, {
        name: existingApp.member?.fullName || applicantUserEmail,
      });
    } catch (mailErr: any) {
      console.warn(`[Submit Application] ${notificationTemplate} email failed:`, mailErr.message);
    }

    return {
      message: returnedToReviewers
        ? 'Corrected application resubmitted directly to the reviewer committee.'
        : 'Application submitted to the Secretariat for review.',
      application: submission.application,
      alreadyFinalized: false
    };
  } catch (error: any) {
    console.error('[Finalize Application Submission] Error:', error.message);
    throw error;
  }
}
