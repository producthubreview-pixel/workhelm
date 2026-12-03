import { db } from "@/lib/db";

/** True only if every provided id belongs to the given user. */
export async function ownsLinkedRecords(
  userId: string,
  ids: { leadId?: string | null; customerId?: string | null; estimateId?: string | null }
): Promise<boolean> {
  if (ids.leadId && !(await db.lead.findFirst({ where: { id: ids.leadId, userId }, select: { id: true } }))) return false;
  if (ids.customerId && !(await db.customer.findFirst({ where: { id: ids.customerId, userId }, select: { id: true } }))) return false;
  if (ids.estimateId && !(await db.estimate.findFirst({ where: { id: ids.estimateId, userId }, select: { id: true } }))) return false;
  return true;
}
