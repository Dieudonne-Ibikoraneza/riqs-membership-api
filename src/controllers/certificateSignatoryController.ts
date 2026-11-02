import { Response } from 'express';
import { randomUUID } from 'crypto';
import { AuthenticatedRequest } from '../middleware/auth';
import { prisma } from '../config/db';
import { objectStorage, DEFAULT_BUCKET } from '../config/storage';

export function signatureImageType(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  return null;
}
export async function getCertificateSignatories(_req: AuthenticatedRequest, res: Response) {
  try {
    const rows = await prisma.certificateSignatory.findMany({ orderBy: { role: 'asc' } });
    if (rows.length !== 2) throw new Error('Certificate signatories are not configured');
    const signatories = await Promise.all(rows.map(async row => {
      let signature: string | null = null;
      if (row.signaturePath) {
        const result = await objectStorage.storage.from(DEFAULT_BUCKET).download(row.signaturePath);
        if (result.error || !result.data) throw new Error('Signature storage unavailable');
        const bytes = Buffer.from(await result.data.arrayBuffer());
        const type = signatureImageType(bytes);
        if (!type) throw new Error('Invalid stored signature');
        signature = `data:${type};base64,${bytes.toString('base64')}`;
      }
      return { role: row.role, name: row.name, signature, updatedAt: row.updatedAt.toISOString() };
    }));
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({ signatories });
  } catch (error) {
    console.error('[Certificate Signatories] Read failed');
    return res.status(503).json({ error: 'Certificate signatories are unavailable. Please retry before exporting a certificate.' });
  }
}
export async function updateCertificateSignatory(req: AuthenticatedRequest, res: Response) {
  if (req.user?.role?.toLowerCase() !== 'admin') return res.status(403).json({ error: 'Only administrators can edit certificate signatories.' });
  const role = req.params.role;
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!['chairman', 'registrar'].includes(role) || !name || name.length > 150) return res.status(400).json({ error: 'Select Chairman or Registrar and provide a name of up to 150 characters.' });
  if (req.file && req.body.removeSignature === 'true') return res.status(400).json({ error: 'Upload a signature or remove it, not both.' });
  const type = req.file ? signatureImageType(req.file.buffer) : null;
  if (req.file && (!type || req.file.size > 2 * 1024 * 1024)) return res.status(400).json({ error: 'Upload a PNG or JPEG signature of at most 2MB.' });
  let uploaded: string | null = null;
  try {
    if (req.file) {
      uploaded = `certificate-signatures/${role}/${randomUUID()}.${type === 'image/png' ? 'png' : 'jpg'}`;
      const result = await objectStorage.storage.from(DEFAULT_BUCKET).upload(uploaded, req.file.buffer, { contentType: type!, cacheControl: '0', upsert: false });
      if (result.error) throw result.error;
    }
    await prisma.$transaction([
      prisma.certificateSignatory.update({ where: { role }, data: { name, ...(uploaded ? { signaturePath: uploaded } : req.body.removeSignature === 'true' ? { signaturePath: null } : {}) } }),
      prisma.auditLog.create({ data: { actionByEmail: req.user.email, actionType: 'CERTIFICATE_SIGNATORY_UPDATED', details: `${role} updated to ${name}; signature ${uploaded ? 'replaced' : req.body.removeSignature === 'true' ? 'removed' : 'retained'}.` } })
    ]);
    return res.json({ message: 'Certificate signatory saved.' });
  } catch (error) {
    if (uploaded) await objectStorage.storage.from(DEFAULT_BUCKET).remove([uploaded]);
    console.error('[Certificate Signatories] Update failed');
    return res.status(500).json({ error: 'Unable to save certificate signatory. Please retry.' });
  }
}
