import type { Prisma } from '@prisma/client';

// Only rewrite separators in RIQS numbers. A category code can itself contain a dash.
export function normalizeMembershipId(value: string): string {
  return value.trim().replace(/^RIQS-(\d{4})-([\w-]+)-(\d+)$/i, 'RIQS/$1/$2/$3');
}

// Support partial searches such as "RIQS-2026-Gr" without splitting F-PrQS.
export function membershipSearchTerm(value: string): string {
  return value.trim().replace(/^RIQS-/i, 'RIQS/').replace(/^(RIQS\/)?(\d{4})-/i, '$1$2/').replace(/([a-z])-(\d+)$/i, '$1/$2');
}

// Existing payment references and external payer codes use the original spelling.
export function legacyMembershipId(value: string): string {
  return value.replace(/^RIQS\/(\d{4})\/([\w-]+)\/(\d+)$/i, 'RIQS-$1-$2-$3');
}

export function changeMembershipCode(value: string, code: string): string {
  const parts = normalizeMembershipId(value).split('/');
  if (parts[0] === 'RIQS' && (parts.length === 4 || parts.length === 3)) {
    parts[parts.length - 2] = code;
  }
  return parts.join('/');
}

// The caller must persist the new ID in this same transaction. Serialize allocation
// per year and code, keeping the original lock key during the format transition.
export async function nextMembershipId(tx: Prisma.TransactionClient, year: number, code: string): Promise<string> {
  const prefix = `RIQS/${year}/${code}/`;
  const legacyPrefix = `RIQS-${year}-${code}-`;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${legacyPrefix}))::text AS locked`;
  const rows = await tx.member.findMany({
    where: { OR: [prefix, legacyPrefix].map(startsWith => ({ membershipId: { startsWith } })) },
    select: { membershipId: true }
  });

  let max = 0n;
  for (const row of rows) {
    if (!row.membershipId) continue;
    const id = normalizeMembershipId(row.membershipId);
    const suffix = id.slice(prefix.length);
    if (!id.startsWith(prefix) || !/^\d+$/.test(suffix)) continue;
    const number = BigInt(suffix);
    if (number > max) max = number;
  }
  return prefix + String(max + 1n).padStart(4, '0');
}
