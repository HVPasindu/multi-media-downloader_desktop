import { createHash } from 'node:crypto'
import { basename } from 'node:path'

export const MAX_TRANSFER_CHECKPOINT_BYTES = 2048

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/i
const HASH = /^[a-f0-9]{64}$/
const DELIVERY = new Set(['direct', 'native-hls', 'native-dash', 'delegated', 'unknown'])
const ACTIVE = new Set(['queued', 'downloading', 'paused', 'interrupted'])
const bytes = (value) => Number.isSafeInteger(value) && value >= 0
const positive = (value) => bytes(value) && value > 0
const keysAre = (object, keys) => object && Object.getPrototypeOf(object) === Object.prototype &&
  Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key))
const destination = (path) => typeof path === 'string' && path
  ? createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex') : null
const mode = (job) => job.output_format === 'mp3' ? 'mp3' : job.video_download_mode ?? 'original'
const quality = (job) => job.output_format === 'mp3' ? job.audio_bitrate_kbps : job.quality
const MEDIA_SUFFIX = /\.(?:mp4|m4a|webm|mkv|aac|opus|mp3|ts)(?:\.part)?$/i

function matchingRole(file, streams, jobId) {
  const name = basename(file)
  const marker = `[job-${jobId}]`
  const at = name.lastIndexOf(marker)
  if (at < 0) return -1
  const suffix = name.slice(at + marker.length)
  if (!MEDIA_SUFFIX.test(suffix)) return -1
  const format = /^\.f([a-z0-9_-]+)\./i.exec(suffix)?.[1]
  if (format) return streams.findIndex((stream) => stream.id === format) >= 0
    ? streams.findIndex((stream) => stream.id === format)
    : streams.length === 1 && streams[0].id === null ? 0 : -1
  return streams.length === 1 && /^\.[a-z0-9]+(?:\.part)?$/i.test(suffix) ? 0 : -1
}

function validStream(stream) {
  return keysAre(stream, ['id', 'role', 'delivery', 'size', 'confidence', 'retained']) &&
    (stream.id === null || (typeof stream.id === 'string' && SAFE_ID.test(stream.id))) &&
    DELIVERY.has(stream.delivery) &&
    (stream.size === null ? stream.confidence === 'unknown'
      : positive(stream.size) && ['exact', 'estimated'].includes(stream.confidence)) &&
    (stream.retained === null || bytes(stream.retained)) &&
    !(stream.size !== null && stream.retained > stream.size)
}

function validCheckpoint(data, job) {
  if (!keysAre(data, ['v', 'job', 'media', 'mode', 'quality', 'destination', 'bytes', 'verified', 'complete', 'streams']) ||
      data.v !== 1 || !positive(job.id) || !positive(job.media_id) || data.job !== job.id ||
      data.media !== job.media_id || data.mode !== mode(job) || data.quality !== quality(job) ||
      typeof data.destination !== 'string' || !HASH.test(data.destination) || !bytes(data.bytes) ||
      typeof data.verified !== 'boolean' || typeof data.complete !== 'boolean' ||
      !Array.isArray(data.streams) || data.streams.length < 1 || data.streams.length > 2 ||
      !data.streams.every(validStream)) return false
  const roles = data.streams.map(({ role }) => role).join('+')
  if (data.mode === 'mp3' ? roles !== 'audio' || ![128, 192, 320].includes(data.quality)
    : !['editing', 'original'].includes(data.mode) || typeof data.quality !== 'string' ||
      !/^[1-9][0-9]{0,5}p$/.test(data.quality) || !['combined', 'video+audio'].includes(roles)) return false
  if (data.streams.length > 1 && (data.streams.some(({ id }) => !id) ||
      new Set(data.streams.map(({ id }) => id)).size !== data.streams.length)) return false
  const sum = data.streams.reduce((n, stream) => n + (stream.retained ?? 0), 0)
  if (!bytes(sum) || sum > data.bytes || (!data.verified && data.streams.some((s) => s.retained !== null)) ||
      (data.streams.every((s) => s.retained !== null) && sum !== data.bytes)) return false
  return !data.complete || sizeOf(data) !== null
}

function sizeOf(data) {
  if (data.streams.some((s) => s.size === null)) return null
  const total = data.streams.reduce((n, s) => n + s.size, 0)
  return positive(total) && total >= data.bytes ? total : null
}

export function readTransferCheckpoint(job) {
  const raw = job.transfer_checkpoint
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_TRANSFER_CHECKPOINT_BYTES) return null
  try {
    const data = JSON.parse(raw)
    return validCheckpoint(data, job) ? data : null
  } catch {
    return null
  }
}

function encode(data, job) {
  if (!validCheckpoint(data, job)) return null
  const raw = JSON.stringify(data)
  return Buffer.byteLength(raw) <= MAX_TRANSFER_CHECKPOINT_BYTES ? raw : null
}

// Selection and local ownership are distinct from a remote resource validator.
// This format carries no assertion that a server will honor continuation.
export function captureTransferCheckpoint(job, execution, snapshot, verification) {
  const streams = execution?.transfer?.streams
  if (!streams?.length || streams.some((s) => s.identityAmbiguous)) return null
  const prior = snapshot.inconclusive && snapshot.total == null ? readTransferCheckpoint(job) : null
  if (prior?.verified && prior.complete && prior.bytes === job.downloaded_bytes &&
      checkRetainedSelection(job, execution) !== 'changed') {
    if (prior.bytes === snapshot.bytes) return job.transfer_checkpoint
    if (verification?.isResumable && verification.reconciledBytes === snapshot.bytes &&
        snapshot.bytes > prior.bytes && snapshot.bytes <= sizeOf(prior)) {
      const offsets = prior.streams.map(() => 0)
      let associated = true
      for (const file of verification.files) {
        const index = matchingRole(file.path, prior.streams, job.id)
        if (!file.owned || index < 0 || offsets[index] || !positive(file.size)) {
          associated = false
          break
        }
        offsets[index] = file.size
      }
      // Independently observed absolute counters must agree with the owned files
      // for advancing roles. This supports a retained denominator, not a live
      // total or an assertion of remote byte-resource continuity.
      if (associated && offsets.reduce((sum, value) => sum + value, 0) === snapshot.bytes &&
          prior.streams.every((stream, i) => {
            const offset = offsets[i]
            const observed = snapshot.streams?.[i]?.observedBytes
            return stream.retained !== null && offset >= stream.retained && offset <= stream.size &&
              (offset === stream.retained || offset === observed)
          })) return job.transfer_checkpoint
    }
    // Keep the prior verified record available during an inconclusive attempt.
    // Its byte count will not match the live row and cannot project as verified.
    if (!verification && snapshot.bytes > prior.bytes && snapshot.bytes <= sizeOf(prior)) {
      return job.transfer_checkpoint
    }
  }
  const selected = streams.map(({ id, role, delivery, size }, index) => {
    const live = snapshot.streams?.[index]
    const value = live && (id == null || live.id === id) && live.bytes !== null ? live : size
    return { id: id ?? null, role, delivery, size: value?.bytes ?? null,
      confidence: value?.confidence ?? 'unknown', retained: null }
  })
  const data = { v: 1, job: job.id, media: job.media_id, mode: mode(job), quality: quality(job),
    destination: destination(execution.downloadPath), bytes: snapshot.bytes, verified: false,
    complete: false, streams: selected }
  data.complete = sizeOf(data) !== null && (snapshot.total === sizeOf(data) || snapshot.bytes === 0)
  return encode(data, job)
}

export function reconcileTransferCheckpoint(job, path, verification) {
  const data = readTransferCheckpoint(job)
  if (!data || data.destination !== destination(path) || !verification?.isResumable ||
      !positive(verification.reconciledBytes)) return null
  const verifiedBytes = verification.reconciledBytes
  const files = verification.files ?? []
  const streams = data.streams.map((stream, i) => {
    const matches = files.filter(({ path }) => matchingRole(path, data.streams, job.id) === i)
    const retained = matches.length === 1 && positive(matches[0].size) ? matches[0].size : null
    return { ...stream, retained }
  })
  const sum = streams.reduce((n, s) => n + (s.retained ?? 0), 0)
  if (sum > verifiedBytes || (sum !== verifiedBytes && streams.every((s) => s.retained !== null))) {
    for (const stream of streams) stream.retained = null
  }
  for (const stream of streams) {
    if (stream.size !== null && stream.retained > stream.size) {
      stream.size = null
      stream.confidence = 'unknown'
    }
  }
  const next = { ...data, bytes: verifiedBytes, verified: true, streams }
  next.complete = data.complete && sizeOf(next) !== null &&
    !streams.some(({ size, retained }) => size !== null && retained > size)
  return encode(next, job)
}

// A pre-dispatch checkpoint can qualify early files only in the verified job
// workspace. This establishes local association, never remote byte identity.
export function matchesEarlyTransferFiles(job, path, ownedFiles, totalBytes) {
  if (!job || !ACTIVE.has(job.status)) return false
  const data = readTransferCheckpoint(job)
  if (!data || data.verified || data.bytes !== 0 || data.destination !== destination(path) ||
      !positive(totalBytes) || !ownedFiles.length || ownedFiles.length > data.streams.length) return false
  const roles = new Set()
  let sum = 0
  for (const file of ownedFiles) {
    const index = matchingRole(file.path, data.streams, job.id)
    if (index < 0 || roles.has(index) || !positive(file.size) ||
        (data.streams[index].confidence === 'exact' && file.size > data.streams[index].size)) return false
    roles.add(index)
    sum += file.size
  }
  return sum === totalBytes
}

export function getTransferFileRole(checkpoint, file) {
  return checkpoint.streams[matchingRole(file, checkpoint.streams, checkpoint.job)]?.role ?? null
}

export function hasChangedTransferDestination(job, path) {
  const data = readTransferCheckpoint(job)
  return Boolean(data && data.bytes > 0 && data.destination !== destination(path))
}

export function withholdTransferCheckpoint(job) {
  const data = readTransferCheckpoint(job)
  return data ? encode({ ...data, verified: false,
    streams: data.streams.map((stream) => ({ ...stream, retained: null })) }, job) : null
}

export function getRetainedTransfer(job) {
  if (!ACTIVE.has(job.status)) return null
  const data = readTransferCheckpoint(job)
  if (!data?.verified || !positive(data.bytes) || data.bytes !== job.downloaded_bytes) return null
  const total = data.complete ? sizeOf(data) : null
  const confidence = total === null ? 'unknown'
    : data.streams.some((s) => s.confidence === 'estimated') ? 'estimated' : 'exact'
  return { bytes: data.bytes, total, confidence }
}

export function checkRetainedSelection(job, execution) {
  const data = readTransferCheckpoint(job)
  if (!data || data.bytes === 0) return 'unproven'
  if (data.destination !== destination(execution.downloadPath)) return 'changed'
  const current = execution.transfer?.streams ?? []
  const expected = data.streams
  if (current.length !== expected.length || current.some((stream, i) =>
    stream.identityAmbiguous || stream.role !== expected[i].role || stream.id !== expected[i].id ||
    stream.delivery !== expected[i].delivery ||
    (stream.size?.confidence === 'exact' && expected[i].confidence === 'exact' &&
      stream.size.bytes !== expected[i].size))) return 'changed'
  return data.verified && data.bytes === job.downloaded_bytes && expected.every(({ id }) => id)
    ? 'matching' : 'unproven'
}
