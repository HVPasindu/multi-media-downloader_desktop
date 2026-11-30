const AUDIO_EXTENSIONS = new Set(['aac', 'm4a', 'mp3', 'opus'])

const lower = (value) => typeof value === 'string' ? value.trim().toLowerCase() : ''
const positive = (value) => Number.isFinite(value) && value > 0
const codecMissing = (value) => ['', 'unknown', 'unspecified'].includes(lower(value))

export function normalizeEditingSources(formats, formatIdCounts) {
  const mp4Formats = []
  const audioFormats = []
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
    const metadata = {
      formatId: id,
      formatIdAmbiguous: formatIdCounts.get(id) > 1,
      fileSize: positive(format.filesize) ? format.filesize : format.filesize_approx
    }

    // A container can support an independently established audio role without proving its codec.
    const audioEvidence = AUDIO_EXTENSIONS.has(extension) || AUDIO_EXTENSIONS.has(audioExtension) ||
      lower(format.resolution) === 'audio only' || positive(format.abr) || !codecMissing(audioCodec)
    if (videoCodec === 'none' && audioCodec !== 'none' && audioEvidence) {
      audioFormats.push({
        ...metadata,
        audioCodec,
        inspectAudioCodec: codecMissing(audioCodec)
      })
      continue
    }

    if (extension !== 'mp4' || videoCodec === 'none' || !Number.isSafeInteger(height) ||
        height <= 0 || height % 2 !== 0 || (positive(width) && width % 2 !== 0)) continue
    const videoOnly = audioCodec === 'none' || (!audioCodec && audioExtension === 'none')
    const hasAudio = !videoOnly && (!codecMissing(audioCodec) ||
      AUDIO_EXTENSIONS.has(audioExtension) || positive(format.abr))
    if (!videoOnly && !hasAudio) continue

    mp4Formats.push({
      ...metadata,
      quality: height + 'p',
      height,
      width: positive(width) ? width : null,
      videoCodec,
      audioCodec,
      audioIncluded: hasAudio,
      videoDynamicRange: lower(format.dynamic_range),
      inspectVideoCodec: codecMissing(videoCodec),
      inspectAudioCodec: hasAudio && codecMissing(audioCodec)
    })
  }
  return { mp4Formats, audioFormats }
}
