// Keep one work item in flight and replace queued values with their latest equivalents.
// The job awaits flush before releasing attempt ownership or changing lifecycle state.
export function createProgressCheckpoint(write) {
  let pending = null
  let running = null
  let error = null
  let accepted = 0
  let written = 0

  function startWrite() {
    if (running || !pending || error) return
    let through
    // Take the batch when the worker starts so same-turn submissions still coalesce.
    running = Promise.resolve().then(() => {
      through = accepted
      const checkpoint = pending
      pending = null
      return write(checkpoint)
    }).then(() => {
      written = through
      running = null
      startWrite()
    }, (failure) => {
      error = failure || new Error('Progress checkpoint write failed')
      pending = null
      running = null
    })
  }

  return {
    schedule(values) {
      if (error) return
      accepted++
      pending = { ...pending, ...values }
      startWrite()
    },
    async flush() {
      // A later submission may share the barrier's batch, but later batches do
      // not extend the barrier. Lifecycle callers close their producer first.
      const barrier = accepted
      while (written < barrier && !error) await running
      return written < barrier ? error : null
    }
  }
}
