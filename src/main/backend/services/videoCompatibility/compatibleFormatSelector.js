import { DownloadError, DOWNLOAD_ERROR_CODES } from '../downloadErrorService.js'

const SAFE_FORMAT_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/i
const VIDEO = new Set(['h264', 'hevc', 'av1', 'vp9', 'vp8'])
const AUDIO = new Set(['aac', 'opus', 'mp3'])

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

export function selectEditingFormat(formats, quality) {
  const videos = Array.isArray(formats?.mp4Formats) ? formats.mp4Formats : []
  const audio = Array.isArray(formats?.audioFormats) ? formats.audioFormats : []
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
    if (video.videoDynamicRange && video.videoDynamicRange !== 'SDR') continue
    if (video.audioIncluded !== true && video.audioIncluded !== false) continue
    const videoCodec = normalizeCodec(video.videoCodec)
    if (!VIDEO.has(videoCodec)) continue

    const audioOptions = video.audioIncluded === true ? [video] : audio.filter(usable)
    for (const track of audioOptions) {
      const audioCodec = track.audioCodecInferred ? 'unknown' : normalizeCodec(track.audioCodec)
      if (!AUDIO.has(audioCodec)) continue
      const score = (videoCodec === 'h264' ? 0 : 2) + (audioCodec === 'aac' ? 0 : 1)
      const combined = track === video
      if (best && (score > best.score || (score === best.score && best.combined && !combined))) {
        continue
      }
      const sourceBytes = (Number(video.fileSize) || 0) + (combined ? 0 : Number(track.fileSize) || 0)
      best = {
        mode: 'editing',
        height,
        width: video.width ?? null,
        selector: combined
          ? 'b[format_id=' + video.formatId + ']'
          : 'bv[format_id=' + video.formatId + ']+ba[format_id=' + track.formatId + ']',
        videoFormatId: video.formatId,
        audioFormatId: track.formatId,
        combined,
        expectedVideoCodec: 'h264',
        expectedAudioCodec: 'aac',
        convertVideo: videoCodec !== 'h264',
        convertAudio: audioCodec !== 'aac',
        requiresInspection: true,
        estimatedRequiredBytes: sourceBytes ? Math.ceil(sourceBytes * (combined ? 3 : 4)) : null,
        score
      }
    }
  }
  if (!best) {
    throw new DownloadError(
      DOWNLOAD_ERROR_CODES.FORMAT_UNAVAILABLE,
      'Editing & Playback is unavailable at this quality. Try Original Quality.'
    )
  }
  return best
}
