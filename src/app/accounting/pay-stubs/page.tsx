import { notFound } from 'next/navigation';
import { getAllocationUserEmail } from '@/lib/subcontractAllocationSession';
import { canAccessPayroll } from '@/lib/payrollAccess';
import { hasDatabasePageAccess } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

export default async function PayStubsPage() {
  const actor = await getAllocationUserEmail();
  if (!actor || !canAccessPayroll(actor) || !await hasDatabasePageAccess(prisma, actor, 'page:/accounting/pay-stubs')) notFound();
  return (
    <iframe
      title="Pay Stub Review"
      src="/pay-stub-viewer/index.html"
      style={{ display: 'block', width: '100%', height: 'calc(100vh - 70px)', minHeight: 600, border: 0 }}
    />
  );
}
