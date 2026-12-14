import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { plannerJson, withPlannerAccess } from '@/lib/facebookPlannerApi';

export function GET(request: NextRequest) {
  return withPlannerAccess(request, async () => {
    const companyId = process.env.PROCORE_COMPANY_ID?.trim();
    if (!companyId) return plannerJson({ error: 'The Procore company is not configured.' }, 503);
    const projects = await prisma.pmcProject.findMany({ where: { companyId },
      select: { procoreProjectId: true, projectNumber: true, projectName: true },
      orderBy: [{ projectName: 'asc' }, { procoreProjectId: 'asc' }],
    });
    return plannerJson({ projects });
  });
}
