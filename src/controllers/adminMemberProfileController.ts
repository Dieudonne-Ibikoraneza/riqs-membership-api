import { Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AuthenticatedRequest } from '../middleware/auth';
import { prisma } from '../config/db';

const profileFields = { id: true, phoneNumber: true, nationalIdOrPassport: true, dateOfBirth: true, gender: true, systemRole: true } as const;
const patchSchema = z.object({
  phoneNumber: z.string().trim().min(1).max(50).regex(/^[+()\d\s.-]+$/, 'Enter a valid phone number.').refine(value => value.replace(/\D/g, '').length >= 6 && value.replace(/\D/g, '').length <= 15, 'Phone numbers must contain 6 to 15 digits.').nullable().optional(),
  nationalIdOrPassport: z.string().trim().min(1).max(100).nullable().optional(),
  dateOfBirth: z.string().date().refine(value => value <= new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString().slice(0, 10), 'Date of birth cannot be in the future.').nullable().optional(),
  gender: z.enum(['Male', 'Female']).nullable().optional(),
}).strict().refine(value => Object.keys(value).length > 0, 'Provide at least one profile field.');

export async function updateMemberIdentity(req: AuthenticatedRequest, res: Response) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required.' });
  if (!['Admin', 'Admin_Assistant'].includes(req.user.role)) return res.status(403).json({ error: 'Only Admins and Admin Assistants can edit member identity fields.' });
  const id = z.string().uuid().safeParse(req.params.id);
  const patch = patchSchema.safeParse(req.body);
  if (!id.success || !patch.success) return res.status(400).json({ error: !id.success ? 'Invalid member ID.' : patch.error!.issues.map(issue => issue.message).join(' ') });
  try {
    const result = await prisma.$transaction(async tx => {
      const current = await tx.member.findUnique({ where: { id: id.data }, select: profileFields });
      if (!current) return { status: 404, error: 'Member not found.' };
      if (['Admin', 'Admin_Assistant', 'Reviewer', 'Head_Reviewer', 'Approver', 'Teacher'].includes(current.systemRole || '')) {
        return { status: 403, error: 'Staff accounts cannot be edited through member profiles.' };
      }
      const data = { ...patch.data, ...(patch.data.dateOfBirth !== undefined ? { dateOfBirth: patch.data.dateOfBirth ? new Date(`${patch.data.dateOfBirth}T00:00:00Z`) : null } : {}) };
      const changes = Object.entries(data).filter(([key, value]) => {
        const before = current[key as keyof typeof current];
        return (before instanceof Date ? before.toISOString() : before) !== (value instanceof Date ? value.toISOString() : value);
      });
      if (!changes.length) return { member: current };
      const member = await tx.member.update({ where: { id: id.data }, data: { ...data, updatedAt: new Date() }, select: profileFields });
      await tx.auditLog.create({ data: {
        memberId: id.data, actionByEmail: req.user!.email, actionType: 'MEMBER_IDENTITY_UPDATED',
        details: JSON.stringify({ changes: Object.fromEntries(changes.map(([field, after]) => [field, { before: current[field as keyof typeof current], after }])) })
      } });
      return { member };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if ('error' in result) return res.status(result.status ?? 500).json({ error: result.error });
    return res.json({ message: 'Member profile updated.', member: result.member });
  } catch (error: any) {
    if (error.code === 'P2034') return res.status(409).json({ error: 'This profile changed while saving. Refresh and try again.' });
    console.error('[Member identity update]', error.message);
    return res.status(500).json({ error: 'Unable to update member profile.' });
  }
}
