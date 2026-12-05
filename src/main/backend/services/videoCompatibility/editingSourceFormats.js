const AUDIO_EXTENSIONS = new Set(['aac', 'm4a', 'mp3', 'opus'])

const lower = (value) => typeof value === 'string' ? value.trim().toLowerCase() : ''
const positive = (value) => Number.isFinite(value) && value > 0
const codecMissing = (value) => ['', 'unknown', 'unspecified'].includes(lower(value))

const safeBytes = (value) => Number.isSafeInteger(value) && value > 0
const bounded = (value) => positive(value) && value <= Number.MAX_SAFE_INTEGER ? value : null

function rateForStream(format, role, urlBitrate) {
  const total = bounded(format.tbr)
  const video = bounded(format.vbr)
  const audio = bounded(format.abr)
  if (role === 'video') return video ?? total ?? urlBitrate
  if (role === 'audio') return audio ?? total ?? urlBitrate
  return total ?? (video && audio ? bounded(video + audio) : null) ?? urlBitrate
}

export function normalizeEditingSources(formats, formatIdCounts, readSizeEvidence = () => ({})) {
  const mp4Formats = []
  const audioFormats = []
  const equivalent = new Map()
  const missing = []
  for (const format of formats) {
    if (format.has_drm) continue
    const id = format.format_id
    const extension = lower(format.ext)
    const videoCodec = lower(format.vcodec)
    const audioCodec = lower(format.acodec)
    const audioExtension = lower(format.audio_ext)
    const dimensions = /^\s*(\d+)\s*x\s*(\d+)\s*$/i.exec(format.resolution ?? '')
    const height = Number.isSafeInteger(format.height) ? format.height : Number(dimensions?.[2])
    const width = Number.isSafeInteger(format.width) ? format.width : Number(dimensions?.[1])
    const addSize = (source, role) => {
      const { duration, urlBitrate } = readSizeEvidence(format, role)
      const seconds = bounded(duration)
      const bitrate = rateForStream(format, role, bounded(urlBitrate))
      const exact = safeBytes(format.filesize) ? format.filesize : null
      const approximate = safeBytes(format.filesize_approx) ? format.filesize_approx : null
      const calculated = seconds && bitrate ? Math.round(seconds * bitrate * 125) : null
      source.formatId = id
      source.formatIdAmbiguous = formatIdCounts.get(id) > 1
      source.protocol = lower(format.protocol) || null
      source.declaredSize = exact ?? approximate
      source.fileSize = source.declaredSize ?? (safeBytes(calculated) ? calculated : null)
      source.isApproximate = source.fileSize !== null && exact === null

      // Only identical direct resources with corroborating metadata can share size evidence.
      // Keep resource URLs inside this function and exclude ranged or externally configured formats.
      const protocol = source.protocol
      if (!['http', 'https'].includes(protocol) || !/^https?:\/\//i.test(format.url ?? '') ||
          format.fragments || format.http_headers || !seconds || codecMissing(videoCodec) ||
          codecMissing(audioCodec) || (role !== 'audio' && (!positive(width) || !positive(height)))) return
      const key = JSON.stringify([format.url, protocol, role, extension, role === 'audio' ? null : width,
        role === 'audio' ? null : height, seconds, videoCodec, audioCodec])
      if (source.declaredSize) {
        const previous = equivalent.get(key)
        equivalent.set(key, previous === undefined || previous === source.declaredSize ? source.declaredSize : null)
      } else if (source.fileSize === null) {
        missing.push([source, key])
      }
    }

    // A container can support an independently established audio role without proving its codec.
    const audioEvidence = AUDIO_EXTENSIONS.has(extension) || AUDIO_EXTENSIONS.has(audioExtension) ||
      lower(format.resolution) === 'audio only' || positive(format.abr) || !codecMissing(audioCodec)
    if (videoCodec === 'none' && audioCodec !== 'none' && audioEvidence) {
      const source = {
        audioCodec,
        inspectAudioCodec: codecMissing(audioCodec)
      }
      addSize(source, 'audio')
      audioFormats.push(source)
      continue
    }

    if (extension !== 'mp4' || videoCodec === 'none' || !Number.isSafeInteger(height) ||
        height <= 0 || height % 2 !== 0 || (positive(width) && width % 2 !== 0)) continue
    const videoOnly = audioCodec === 'none' || (!audioCodec && audioExtension === 'none')
    const hasAudio = !videoOnly && (!codecMissing(audioCodec) ||
      AUDIO_EXTENSIONS.has(audioExtension) || positive(format.abr))
    if (!videoOnly && !hasAudio) continue

    const source = {
      quality: height + 'p',
      height,
      width: positive(width) ? width : null,
      videoCodec,
      audioCodec,
      audioIncluded: hasAudio,
      videoDynamicRange: lower(format.dynamic_range),
      inspectVideoCodec: codecMissing(videoCodec),
      inspectAudioCodec: hasAudio && codecMissing(audioCodec)
    }
    addSize(source, hasAudio ? 'combined' : 'video')
    mp4Formats.push(source)
  }
  for (const [source, key] of missing) {
    const bytes = equivalent.get(key)
    if (bytes) {
      source.fileSize = bytes
      source.isApproximate = true
    }
  }
  return { mp4Formats, audioFormats }
}
