// Finalization shares the existing job admission slots. Estimate a per-job
// CPU share once at dispatch, bounded by the qualified software ceiling.
export function editingThreadBudget(available, activeJobs) {
  const slots = activeJobs === 2 ? 2 : 1
  if (!Number.isSafeInteger(available) || available < 1) return 1
  return Math.min(4, Math.max(1, Math.floor(available / slots)))
}

// Account for the explicit thread settings of owned FFmpeg operations.
// FFmpeg and the OS may use additional threads independently of these limits.
export function createEditingProcessingBudget(available) {
  const cpu = Number.isSafeInteger(available) && available > 0 ? available : 1
  const capacity = Math.max(4, Math.min(14, cpu - 1))
  const active = new Map()
  const pending = []
  let allocated = 0
  let heavy = false

  function drain() {
    while (pending.length && active.size < 2) {
      const request = pending[0]
      const free = capacity - allocated
      const minimum = request.video ? (request.audio ? 4 : 3) : request.audio ? 3 : 1
      if (free < minimum || (request.heavy && heavy)) break
      pending.shift()
      request.signal.removeEventListener('abort', request.abort)
      const share = request.video && active.size === 0 && request.companion
        ? Math.min(free, Math.max(minimum, Math.floor(capacity / 2))) : free
      const filters = request.video || request.audio ? 1 : 0
      const audioEncoder = request.audio ? 1 : 0
      const encoder = request.video ? Math.min(4, share - 1 - filters - audioEncoder) : 0
      const decoder = request.video ? Math.min(4, share - encoder - filters - audioEncoder) : 1
      const cost = decoder + encoder + filters + audioEncoder
      const lease = {
        decoder,
        encoder,
        audioEncoder,
        filters,
        release() {
          if (active.get(request.owner) !== lease) return false
          active.delete(request.owner)
          allocated -= cost
          if (request.heavy) heavy = false
          drain()
          return true
        }
      }
      active.set(request.owner, lease)
      allocated += cost
      if (request.heavy) heavy = true
      request.resolve(Object.freeze(lease))
    }
  }

  return {
    acquire(owner, { video, audio, heavy: heavyWork, companion }, signal, onWaiting) {
      if (active.has(owner) || pending.some((request) => request.owner === owner)) {
        throw new Error('This processing attempt already owns a resource request')
      }
      if (signal.aborted) return Promise.resolve(null)
      return new Promise((resolve) => {
        const request = { owner, video, audio, heavy: heavyWork, companion, signal, resolve }
        request.abort = () => {
          const index = pending.indexOf(request)
          if (index < 0) return
          pending.splice(index, 1)
          resolve(null)
          drain()
        }
        signal.addEventListener('abort', request.abort, { once: true })
        pending.push(request)
        drain()
        if (pending.includes(request)) onWaiting?.()
      })
    },
    snapshot: () => ({ capacity, allocated, active: active.size, waiting: pending.length, heavy })
  }
}
