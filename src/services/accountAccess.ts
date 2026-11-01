export const RENEWAL_DEACTIVATED_MESSAGE = 'Your account has been deactivated because your membership renewal is at least 12 months overdue. Please contact the RIQS Secretariat to arrange payment and reactivation.';
export function accountAccessError(member: { isLocked?: boolean | null; renewalDeactivatedAt?: Date | null }) {
  if (member.isLocked) return { error: 'Your account has been locked. Please contact the administrator.', code: 'ACCOUNT_LOCKED' };
  if (member.renewalDeactivatedAt) return { error: RENEWAL_DEACTIVATED_MESSAGE, code: 'RENEWAL_DEACTIVATED' };
  return null;
}
