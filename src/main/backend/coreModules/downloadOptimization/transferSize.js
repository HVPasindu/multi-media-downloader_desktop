export const SOURCE_SIZE = Symbol('selected transfer size')

export const isTransferSize = (value) => Number.isSafeInteger(value) && value > 0
const bounded = (value) => Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER
  ? value : null
const codecKnown = (value) => typeof value === 'string' &&
  !['', 'unknown', 'unspecified'].includes(value.trim().toLowerCase())

function sourceRate(format, role, urlBitrate) {
  const total = bounded(format.tbr)
  const video = bounded(format.vbr)
  const audio = bounded(format.abr)
  const resourceRate = bounded(urlBitrate)
  return role === 'video' ? video ?? total ?? resourceRate
    : role === 'audio' ? audio ?? total ?? resourceRate
    : total ?? (video && audio ? bounded(video + audio) : null) ?? resourceRate
}

// yt-dlp's source bitrate fields are in decimal kbps. A component rate can
// describe an entire resource only when that resource has no other stream.
export function resolveSourceSize(format, role, { duration, urlBitrate } = {}) {
  const exact = isTransferSize(format.filesize) ? format.filesize : null
  if (exact) return { bytes: exact, confidence: 'exact', declaredSize: exact }
  const approximate = isTransferSize(format.filesize_approx) ? format.filesize_approx : null
  if (approximate) return { bytes: approximate, confidence: 'estimated', declaredSize: approximate }
  const rate = sourceRate(format, role, urlBitrate)
  const seconds = bounded(duration)
  const bytes = seconds && rate ? Math.round(seconds * rate * 125) : null
  return isTransferSize(bytes)
    ? { bytes, confidence: 'estimated', declaredSize: null }
    : { bytes: null, confidence: 'unknown', declaredSize: null }
}

// Identical direct resources with corroborating metadata may share only an
// estimated size. URLs and request details stay in this analysis-local map.
export function createEquivalentSizeEvidence() {
  const groups = new Map()
  return {
    record(format, role, { width, height }, evidence, size) {
      const protocol = typeof format.protocol === 'string' ? format.protocol.trim().toLowerCase() : null
      if (!['http', 'https'].includes(protocol) || typeof format.url !== 'string' ||
          !/^https?:\/\//i.test(format.url) || format.has_drm || format.fragments || format.http_headers ||
          !bounded(evidence.duration) || !codecKnown(format.vcodec) || !codecKnown(format.acodec) ||
          (role !== 'audio' && (!bounded(width) || !bounded(height)))) return
      const key = JSON.stringify([format.url, protocol, role, String(format.ext ?? '').toLowerCase(),
        role === 'audio' ? null : width, role === 'audio' ? null : height, evidence.duration,
        format.vcodec.trim().toLowerCase(), format.acodec.trim().toLowerCase()])
      let group = groups.get(key)
      if (!group) {
        group = { bytes: null, rate: null, conflict: false, missing: [] }
        groups.set(key, group)
      }
      const rate = sourceRate(format, role, evidence.urlBitrate)
      if ((rate && group.rate && rate !== group.rate) ||
          (size.declaredSize && group.bytes && size.declaredSize !== group.bytes)) group.conflict = true
      group.rate ??= rate
      group.bytes ??= size.declaredSize
      if (size.bytes === null) group.missing.push(size)
    },
    resolve() {
      for (const { bytes, conflict, missing } of groups.values()) {
        if (!bytes || conflict) continue
        for (const size of missing) {
          size.bytes = bytes
          size.confidence = 'estimated'
        }
      }
    }
  }
}

export function summarizeTransferSize(streams) {
  if (!streams.length || streams.some(({ size }) => !isTransferSize(size.bytes))) {
    return { sourceBytes: null }
  }
  const sourceBytes = streams.reduce((sum, stream) => sum + stream.size.bytes, 0)
  return isTransferSize(sourceBytes)
    ? { sourceBytes, sourceBytesIsEstimate: streams.some(({ size }) => size.confidence === 'estimated') }
    : { sourceBytes: null }
}
