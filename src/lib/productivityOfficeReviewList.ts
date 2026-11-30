export type OfficeReviewFilter = "all" | "needs_review" | "reviewed";

export function listProjectsByOfficeReview<T extends { projectId: string; projectName: string }>(
  projects: T[],
  reviewedIds: ReadonlySet<string>,
  filter: OfficeReviewFilter,
): T[] {
  return projects
    .filter(({ projectId }) => filter === "all" || reviewedIds.has(projectId) === (filter === "reviewed"))
    .sort((a, b) => Number(reviewedIds.has(a.projectId)) - Number(reviewedIds.has(b.projectId))
      || a.projectName.localeCompare(b.projectName));
}
