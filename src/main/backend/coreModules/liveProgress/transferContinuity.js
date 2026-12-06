// The existing database stores aggregate bytes, without source/role provenance.
// Keep same-session proof bounded; a missing entry cannot validate an older total.
const checkpoints = new Map()
const MAX_CHECKPOINTS = 128

function selectionKey(transfer) {
  const streams = transfer?.streams
  if (!streams?.length || streams.length > 2 ||
      streams.some(({ id, identityAmbiguous }) => !id || identityAmbiguous) ||
      new Set(streams.map(({ id }) => id)).size !== streams.length) return null
  return JSON.stringify(streams.map(({ id, role, delivery }) => [id, role, delivery]))
}

export function rememberRetainedTransfer(jobId, execution, retainedBytes, snapshot) {
  const selection = selectionKey(execution?.transfer)
  checkpoints.delete(jobId)
  if (!Number.isSafeInteger(retainedBytes) || retainedBytes <= 0 || !execution?.downloadPath) return
  const total = Number.isSafeInteger(snapshot?.total) && snapshot.total >= retainedBytes
    ? snapshot.total : null
  checkpoints.set(jobId, {
    selection, destination: execution.downloadPath, bytes: retainedBytes,
    total, confidence: total === null ? 'unknown' : snapshot.confidence,
    attempt: snapshot.attempt
  })
  if (checkpoints.size > MAX_CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value)
}

export function getRetainedTransfer(job) {
  if (!['paused', 'interrupted', 'queued', 'downloading'].includes(job.status)) return null
  const checkpoint = checkpoints.get(job.id)
  if (!checkpoint || checkpoint.bytes !== job.downloaded_bytes) return null
  const { bytes, total, confidence, attempt } = checkpoint
  return { bytes, total, confidence, attempt }
}

export function checkRetainedSelection(job, execution) {
  const previous = checkpoints.get(job.id)
  if (!(job.downloaded_bytes > 0) || !previous) return 'unproven'
  const current = selectionKey(execution.transfer)
  if (previous.destination !== execution.downloadPath ||
      (previous.selection && previous.selection !== current)) return 'changed'
  return previous.selection && current === previous.selection ? 'matching' : 'unproven'
}

export function forgetRetainedTransfer(jobId) {
  checkpoints.delete(jobId)
}
