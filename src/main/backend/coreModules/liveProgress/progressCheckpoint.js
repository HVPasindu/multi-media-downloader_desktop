// Keep one work item in flight and replace queued values with their latest equivalents.
// The job awaits flush before releasing attempt ownership or changing lifecycle state.
export function createProgressCheckpoint(write) {
  let pending = null
  let running = null
  let error = null
  return {
    schedule(values) {
      if (error) return
      pending = { ...pending, ...values }
      running ??= Promise.resolve().then(async () => {
        while (pending) {
          const checkpoint = pending
          pending = null
          await write(checkpoint)
        }
      }).catch((failure) => {
        error = failure
        pending = null
      }).finally(() => { running = null })
    },
    async flush() {
      while (running) await running
      return error
    }
  }
}
