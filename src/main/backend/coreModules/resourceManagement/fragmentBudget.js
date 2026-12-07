// Slot accounting for isolated qualification. Slots represent candidate fragment work,
// not connections, manifests or retry traffic. The existing production queue owns admission.
export function createFragmentBudget(totalSlots) {
  if (!Number.isSafeInteger(totalSlots) || totalSlots < 1 || totalSlots > 8) {
    throw new RangeError('Invalid qualification slot budget')
  }
  const active = new Map()
  let used = 0

  const budget = {
    reserve(jobId, attempt, slots) {
      if (!Number.isSafeInteger(jobId) || jobId < 1 || typeof attempt !== 'symbol' || ![1, 2, 4].includes(slots)) {
        return null
      }
      const current = active.get(jobId)
      if (current) return current.attempt === attempt && current.slots === slots ? current : null
      if (active.size === 2 || used + slots > totalSlots) return null
      const reservation = Object.freeze({ jobId, attempt, slots })
      active.set(jobId, reservation)
      used += slots
      return reservation
    },
    release(reservation) {
      if (!reservation || active.get(reservation.jobId) !== reservation) return false
      active.delete(reservation.jobId)
      used -= reservation.slots
      return true
    },
    async withReservation(jobId, attempt, slots, task) {
      if (active.has(jobId)) return null
      const reservation = budget.reserve(jobId, attempt, slots)
      if (!reservation) return null
      try {
        return await task(reservation)
      } finally {
        budget.release(reservation)
      }
    }
  }
  return budget
}
