const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/i
export const isByteCount = (value) => Number.isSafeInteger(value) && value >= 0
const isTotal = (value) => isByteCount(value) && value > 0
const SAMPLE_MS = 250
const STALE_MS = 3000
let nextAttempt = 0

export function readProgressFormatId(line, progressIndex) {
  const marker = 'APPLAN2_FORMAT:'
  const start = line.indexOf(marker)
  if (start < 0 || start >= progressIndex) return null
  const value = line.slice(start + marker.length, progressIndex).trim()
  if (value === '' || value === 'NA' || value === 'null') return null
  const match = /^"([a-z0-9][a-z0-9_-]{0,79})"$/i.exec(value)
  return match?.[1] ?? false
}

export function createTransferProgress(retainedOffset = 0, now = () => performance.now()) {
  const attempt = ++nextAttempt
  const offset = isByteCount(retainedOffset) ? retainedOffset : 0
  let stage = 'preparing'
  let records = []
  let observed = false
  let sawNativeSize = false
  let needsRetainedAssociation = false
  let retainedPlanMatches = false
  let unattributed = 0
  let missingIdentity = false
  let identityConflict = false
  let finished = false
  let sequence = 0
  let lastPublished = -Infinity
  let lastBytesAt = null
  let firstBytesAt = null
  let sample = null
  let highWater = offset
  let speed = null
  let published = null
  let dirty = false

  function checkpoint() {
    const sum = records.reduce((total, item) => total + item.bytes, 0)
    const bytes = Math.max(offset, unattributed, isByteCount(sum) ? sum : 0)
    const offsetAccountedFor = retainedPlanMatches || offset === 0 || records.length === 1 ||
      (records.every((r) => r.seen) && isByteCount(sum) && sum >= offset)
    const known = (observed || retainedPlanMatches) && !missingIdentity && !identityConflict &&
      !needsRetainedAssociation && offsetAccountedFor && records.length > 0 &&
      records.every((r) => isTotal(r.total) && r.total >= r.bytes)
    const sumTotal = known ? records.reduce((total, r) => total + r.total, 0) : null
    const total = isTotal(sumTotal) && sumTotal >= bytes ? sumTotal : null
    const confidence = total === null ? 'unknown' : records.some((r) => !r.exact) ? 'estimated' : 'exact'
    return { bytes, total, confidence, attempt }
  }

  function publish(time, force = false) {
    if (!force && time - lastPublished < SAMPLE_MS) {
      dirty = true
      return
    }
    dirty = false
    const { bytes, total, confidence } = checkpoint()
    const percent = finished ? 100 : total && (stage === 'downloading' || retainedPlanMatches)
      ? Math.min(99.9, Math.round((bytes / total) * 1000) / 10) : null
    const seconds = total > bytes && speed > 0 && stage === 'downloading'
      ? Math.max(1, Math.round((total - bytes) / speed)) : null
    published = { attempt, sequence: ++sequence, stage, bytes, total, confidence, percent, finished,
      speed: stage === 'downloading' ? speed : null, eta: isTotal(seconds) ? seconds : null }
    lastPublished = time
  }

  function setStage(next) {
    if (stage === next) return
    stage = next
    if (next !== 'downloading') speed = null
    publish(now(), true)
  }

  publish(now(), true)
  return {
    select(transfer, { matchingRetainedPlan = false, retainedStreams = [] } = {}) {
      retainedPlanMatches = offset > 0 && matchingRetainedPlan
      const streams = (transfer?.streams ?? []).slice(0, 2)
      const ids = new Set(streams.map(({ id }) => id))
      identityConflict = streams.some(({ id, identityAmbiguous }) =>
        identityAmbiguous || (id != null && (typeof id !== 'string' || !SAFE_ID.test(id)))) ||
        (streams.length > 1 && (ids.size !== streams.length || ids.has(null) || ids.has(undefined)))
      records = streams.map(({ id, size }, i) => ({
        id, bytes: retainedPlanMatches ? retainedStreams[i]?.retained ?? 0 : 0,
        total: size?.bytes, exact: size?.confidence === 'exact', seen: false, done: false
      }))
      needsRetainedAssociation = retainedStreams.length > 1 &&
        records.reduce((sum, record) => sum + record.bytes, 0) < offset
      publish(now(), true)
    },
    consume(event, id) {
      if (finished || (event.status !== 'downloading' && event.status !== 'finished') ||
          !isByteCount(event.downloaded_bytes) || records.length === 0) return false
      const prevSum = records.reduce((sum, r) => sum + r.bytes, 0)
      const validId = typeof id === 'string' && SAFE_ID.test(id)
      const missingId = id == null
      const sole = records.length === 1 ? records[0] : null
      const record = identityConflict ? null
        : sole && (missingId || (validId && !sole.id)) ? sole
        : validId ? records.find((r) => r.id === id) : null
      // The first count of another resumed stream can include retained bytes.
      const resumedStreamBaseline = offset > 0 && record && !record.seen && event.downloaded_bytes > 0
      if (!record) {
        if (missingId) missingIdentity = true
        else identityConflict = true
        unattributed = Math.max(unattributed, event.downloaded_bytes)
      } else if (record.done) {
        return false
      } else if (event.downloaded_bytes < record.bytes) {
        if (!record.seen) return false
        identityConflict = true
      } else {
        const aggregate = records.reduce((sum, r) => sum + (r === record ? event.downloaded_bytes : r.bytes), 0)
        if (!isByteCount(aggregate)) return false
        if (!record.id && validId) record.id = id
        record.seen = true
        record.bytes = event.downloaded_bytes
        record.done = event.status === 'finished' &&
          (!isTotal(event.total_bytes) || event.total_bytes === record.bytes)
        if (isTotal(event.total_bytes)) {
          sawNativeSize = true
          record.total = event.total_bytes
          record.exact = true
        } else if (record.done && isTotal(record.bytes)) {
          sawNativeSize = true
          record.total = record.bytes
          record.exact = true
        } else if (!record.exact && isTotal(event.total_bytes_estimate)) {
          sawNativeSize = true
          record.total = event.total_bytes_estimate
        }
      }
      // Every expected counter must cover the largest unidentified observation.
      // This proves the retained count is already covered regardless of its role.
      const reconciled = missingIdentity && !identityConflict &&
        records.every((r) => r.seen && r.bytes >= unattributed)
      if (reconciled) {
        missingIdentity = false
        unattributed = 0
      }
      const nextSum = records.reduce((sum, r) => sum + r.bytes, 0)
      const associated = needsRetainedAssociation && records.every((r) => r.seen) && nextSum >= offset
      if (associated) needsRetainedAssociation = false
      const legacyOffsetReconciled = !retainedPlanMatches && offset > 0 && records.length > 1 &&
        records.every((r) => r.seen) && prevSum < offset && nextSum >= offset
      const unresolvedAggregate = !retainedPlanMatches && offset > 0 && records.length > 1 &&
        records.every((r) => r.seen) && nextSum < offset
      const ambiguous = missingIdentity || identityConflict || needsRetainedAssociation || unresolvedAggregate
      observed = true
      const time = now()
      const bytes = Math.max(offset, unattributed, nextSum)
      if (event.downloaded_bytes > 0 && firstBytesAt === null) firstBytesAt = time
      const advanced = bytes > highWater
      if (!ambiguous && (!sample || reconciled || associated || legacyOffsetReconciled || resumedStreamBaseline || (advanced && time - lastBytesAt >= STALE_MS))) {
        sample = { bytes, time }
        speed = null
      } else if (!ambiguous && bytes > sample.bytes && time - sample.time >= SAMPLE_MS) {
        const measured = (bytes - sample.bytes) * 1000 / (time - sample.time)
        speed = Math.min(Number.MAX_SAFE_INTEGER, speed === null ? measured : speed * 0.35 + measured * 0.65)
        sample = { bytes, time }
      }
      if (lastBytesAt === null || advanced) lastBytesAt = time
      highWater = Math.max(highWater, bytes)
      if (ambiguous) speed = null
      const changedStage = stage !== 'downloading'
      stage = 'downloading'
      publish(time, changedStage || reconciled || associated || event.status === 'finished' || (published.speed !== null && speed === null))
      return !ambiguous && records.every((r) => r.done)
    },
    finish(next) {
      const newlyFinished = !finished
      finished = true
      if (stage !== next) setStage(next)
      else if (newlyFinished) publish(now(), true)
    },
    setStage,
    checkpoint,
    hasInconclusiveSize: () => !sawNativeSize && !missingIdentity && !identityConflict,
    streamSizes: () => records.map(({ id, total, exact, seen, bytes }) => ({
      id, bytes: total ?? null, confidence: total == null ? 'unknown' : exact ? 'exact' : 'estimated',
      observedBytes: seen ? bytes : null
    })),
    firstBytesAt: () => firstBytesAt,
    lastBytesAt: () => lastBytesAt,
    snapshot() {
      const time = now()
      if (dirty) publish(time)
      const age = lastBytesAt === null ? null : Math.max(0, Math.round(time - lastBytesAt))
      const stalled = stage === 'downloading' && age !== null && age >= STALE_MS
      return { ...published, age, stalled, ...(stalled ? { speed: null, eta: null } : {}) }
    }
  }
}
