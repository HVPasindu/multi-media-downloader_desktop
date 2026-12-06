import { createEquivalentSizeEvidence, resolveSourceSize, SOURCE_SIZE } from '../../coreModules/downloadOptimization/transferSize.js'

const AUDIO_EXTENSIONS = new Set(['aac', 'm4a', 'mp3', 'opus'])

const lower = (value) => typeof value === 'string' ? value.trim().toLowerCase() : ''
const positive = (value) => Number.isFinite(value) && value > 0
const codecMissing = (value) => ['', 'unknown', 'unspecified'].includes(lower(value))

export function normalizeEditingSources(formats, formatIdCounts, readSizeEvidence = () => ({})) {
  const mp4Formats = []
  const audioFormats = []
  const equivalent = createEquivalentSizeEvidence()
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
      const evidence = readSizeEvidence(format, role)
      const size = resolveSourceSize(format, role, evidence)
      source.formatId = id
      source.formatIdAmbiguous = formatIdCounts.get(id) > 1
      source.protocol = lower(format.protocol) || null
      source.declaredSize = size.declaredSize
      source[SOURCE_SIZE] = size
      equivalent.record(format, role, { width, height }, evidence, size)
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
  equivalent.resolve()
  return { mp4Formats, audioFormats }
}
