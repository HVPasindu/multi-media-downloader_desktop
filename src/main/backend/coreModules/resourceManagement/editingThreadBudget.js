// Finalization shares the existing job admission slots. Estimate a per-job
// CPU share once at dispatch, bounded by the qualified software ceiling.
export function editingThreadBudget(available, activeJobs) {
  const slots = activeJobs === 2 ? 2 : 1
  if (!Number.isSafeInteger(available) || available < 1) return 1
  return Math.min(4, Math.max(1, Math.floor(available / slots)))
}
