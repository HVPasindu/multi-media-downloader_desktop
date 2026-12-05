import { DownloadError, DOWNLOAD_ERROR_CODES } from '../downloadErrorService.js'
import { describeTransfer } from '../../coreModules/downloadOptimization/transferPolicy.js'

const SAFE_FORMAT_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/i
const VIDEO = new Set(['h264', 'hevc', 'av1', 'vp9', 'vp8'])
const AUDIO = new Set(['aac', 'opus', 'mp3'])
const SDR_OR_UNKNOWN = new Set(['', 'sdr', 'unknown', 'unspecified'])
const EDITING_SOURCES = Symbol('editingSources')
const EXACT_EDITING_SELECTOR =
  /^(b|bv|ba|all)\[format_id=([A-Za-z0-9][A-Za-z0-9_-]{0,79})\]$|^(\d{1,80})$/
const safeBytes = (value) => Number.isSafeInteger(value) && value > 0
const diskSizeHint = (format) => {
  const bytes = format.declaredSize === undefined ? format.fileSize : format.declaredSize
  return safeBytes(bytes) ? bytes : 0
}

export function isExactEditingSelector(value) {
  if (typeof value !== 'string') return false
  const parts = value.split('+')
  if (parts.length > 2) return false
  const ids = parts.map((part, index) => {
    const match = EXACT_EDITING_SELECTOR.exec(part)
    if (!match || match[0] !== part) return null
    const expectedRole = parts.length === 1 ? 'b' : index === 0 ? 'bv' : 'ba'
    return match[3] || (match[1] === 'all' || match[1] === expectedRole ? match[2] : null)
  })
  return ids.every(Boolean) && (ids.length === 1 || ids[0] !== ids[1])
}

export function normalizeCodec(value) {
  if (value == null || value === '') return 'missing'
  if (typeof value !== 'string') return 'unknown'
  const codec = value.toLowerCase()
  if (codec === 'none') return 'none'
  if (/^(?:h264|avc1(?:\.[0-9a-f]{6})?)$/.test(codec)) return 'h264'
  if (/^(?:hevc|h265|(?:hvc1|hev1)(?:\.[a-z0-9]+)*)$/.test(codec)) return 'hevc'
  if (/^(?:av1|av01(?:\.[a-z0-9]+)*)$/.test(codec)) return 'av1'
  if (/^(?:vp9|vp09(?:\.\d+)*)$/.test(codec)) return 'vp9'
  if (/^(?:vp8|vp08(?:\.\d+)*)$/.test(codec)) return 'vp8'
  if (/^(?:aac|mp4a\.40\.(?:2|5|29))$/.test(codec)) return 'aac'
  if (codec === 'opus' || codec === 'mp3') return codec
  return 'unknown'
}

function findEditingFormat(formats, quality, includeTransfer = false) {
  const sources = formats?.[EDITING_SOURCES] ?? formats
  const videos = Array.isArray(sources?.mp4Formats) ? sources.mp4Formats : []
  const audio = Array.isArray(sources?.audioFormats) ? sources.audioFormats : []
  const idCounts = new Map()
  for (const { formatId } of [...videos, ...audio].filter(Boolean)) {
    idCounts.set(formatId, (idCounts.get(formatId) ?? 0) + 1)
  }
  const usable = (format) =>
    typeof format?.formatId === 'string' &&
    SAFE_FORMAT_ID.test(format.formatId) &&
    idCounts.get(format.formatId) === 1 &&
    format.formatIdAmbiguous !== true

  const height = Number.parseInt(quality, 10)
  let best = null
  for (const video of videos) {
    if (!usable(video) || video.quality !== quality || video.height !== height) continue
    const range = String(video.videoDynamicRange ?? '').trim().toLowerCase()
    if (!SDR_OR_UNKNOWN.has(range)) continue
    if (video.audioIncluded !== true && video.audioIncluded !== false) continue
    const videoCodec = normalizeCodec(video.videoCodec)
    if (!VIDEO.has(videoCodec) && video.inspectVideoCodec !== true) continue

    const audioOptions = video.audioIncluded === true ? [video] : audio.filter(usable)
    for (const track of audioOptions) {
      const audioCodec = track.audioCodecInferred ? 'unknown' : normalizeCodec(track.audioCodec)
      if (!AUDIO.has(audioCodec) && track.inspectAudioCodec !== true) continue
      const provisional = video.inspectVideoCodec === true || track.inspectAudioCodec === true || range !== 'sdr'
      const unresolvedCodec = video.inspectVideoCodec === true || track.inspectAudioCodec === true
      const score = (unresolvedCodec ? 4 : 0) + (videoCodec === 'h264' ? 0 : 2) + (audioCodec === 'aac' ? 0 : 1)
      const combined = track === video
      if (best && (score > best.score || (score === best.score && best.combined && !combined))) {
        continue
      }
      const totalBytes = video.fileSize + (combined ? 0 : track.fileSize)
      const sourceBytes = safeBytes(video.fileSize) && (combined || safeBytes(track.fileSize)) &&
        safeBytes(totalBytes) ? totalBytes : null
      // Transfer estimates are informative. Preserve the existing declared-size disk hint.
      const requiredBytes = (diskSizeHint(video) + (combined ? 0 : diskSizeHint(track))) *
        (combined ? 3 : 4)
      // The role-prefixed selectors require explicit codecs. When raw role evidence is
      // independent of codec metadata, use the unique exact ID and verify the local file.
      const exact = (role, formatId, uncertain) => (uncertain ? 'all' : role) + '[format_id=' + formatId + ']'
      best = {
        mode: 'editing',
        height,
        width: video.width ?? null,
        selector: combined
          ? exact('b', video.formatId, unresolvedCodec)
          : exact('bv', video.formatId, video.inspectVideoCodec) + '+' +
            exact('ba', track.formatId, track.inspectAudioCodec),
        videoFormatId: video.formatId,
        audioFormatId: track.formatId,
        combined,
        expectedVideoCodec: 'h264',
        expectedAudioCodec: 'aac',
        convertVideo: videoCodec !== 'h264',
        convertAudio: audioCodec !== 'aac',
        requiresInspection: true,
        provisional,
        sourceBytes,
        sourceBytesIsEstimate: sourceBytes === null ? null : Boolean(video.isApproximate || track.isApproximate),
        estimatedRequiredBytes: safeBytes(requiredBytes) ? requiredBytes : null,
        score,
        ...(includeTransfer ? { transfer: describeTransfer({ video, audio: combined ? null : track }) } : {})
      }
    }
  }
  return best
}

export function addEditingAvailability(formats, sources) {
  Object.defineProperty(formats, EDITING_SOURCES, { value: sources })
  const qualities = [...new Set(sources.mp4Formats.map(({ quality }) => quality))]
    .sort((a, b) => parseInt(b, 10) - parseInt(a, 10))
  formats.editingMp4 = qualities.flatMap((quality) => {
    const plan = findEditingFormat(formats, quality)
    return plan ? [{
      quality,
      status: plan.provisional ? 'provisional' : 'eligible',
      sourceBytes: plan.sourceBytes,
      ...(plan.sourceBytes !== null ? { sourceBytesIsEstimate: plan.sourceBytesIsEstimate } : {})
    }] : []
  })
}

export function selectEditingFormat(formats, quality, { partialExtraction = false } = {}) {
  const plan = findEditingFormat(formats, quality, true)
  if (!plan) {
    throw new DownloadError(
      DOWNLOAD_ERROR_CODES.FORMAT_UNAVAILABLE,
      'Editing & Playback is unavailable at this quality. Try Original Quality.'
    )
  }
  if (!partialExtraction) return plan
  // Keep the same source IDs. A degraded snapshot may not supply the extractor's role fields.
  const exactId = (id) => /^\d+$/.test(id) ? id : 'all[format_id=' + id + ']'
  return {
    ...plan,
    transfer: { ...plan.transfer, fragmentCandidate: false },
    selector: plan.combined
      ? exactId(plan.videoFormatId)
      : exactId(plan.videoFormatId) + '+' + exactId(plan.audioFormatId),
    provisional: true
  }
}
