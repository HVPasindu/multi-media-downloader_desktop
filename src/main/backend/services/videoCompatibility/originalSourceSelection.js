export function findOriginalMp4Source(availableFormats, requestedQuality) {
  const mp4Formats = Array.isArray(availableFormats?.mp4Formats) ? availableFormats.mp4Formats : []
  const audioFormats = Array.isArray(availableFormats?.audioFormats)
    ? availableFormats.audioFormats
    : []

  const hasFormatId = (format) =>
    typeof format?.formatId === 'string' && format.formatId.trim().length > 0

  const matchingVideos = mp4Formats.filter(
    (format) => format?.quality === requestedQuality && hasFormatId(format)
  )

  // 1. Prefer video-only MP4 with separate compatible audio
  const videoOnly = [...matchingVideos].reverse().find((format) => format.audioIncluded === false)

  const isPreferredAudio = (format) => {
    if (!hasFormatId(format)) return false
    const ext = String(format.extension || '').toLowerCase()
    const codec = String(format.audioCodec || '').toLowerCase()
    return (
      ext === 'm4a' ||
      ext === 'mp4' ||
      ext === 'aac' ||
      codec.includes('aac') ||
      codec.includes('mp4a')
    )
  }

  const compatibleAudio =
    [...audioFormats].reverse().find(isPreferredAudio) ||
    [...audioFormats].reverse().find(hasFormatId)

  // 2. Otherwise use a combined MP4 stream containing audio
  const combinedVideo = [...matchingVideos]
    .reverse()
    .find((format) => format.audioIncluded === true)

  if (videoOnly && compatibleAudio) {
    const selector = `${videoOnly.formatId}+${compatibleAudio.formatId}`
    const vSize = Number(videoOnly.fileSize) || 0
    const aSize = Number(compatibleAudio.fileSize) || 0
    const estimatedRequiredBytes = vSize > 0 || aSize > 0 ? Math.ceil((vSize + aSize) * 2.5) : null

    return {
      selector,
      type: 'separate_merge',
      formatSelector: selector,
      estimatedRequiredBytes,
      videoFormat: videoOnly,
      audioFormat: compatibleAudio
    }
  } else if (combinedVideo) {
    const selector = combinedVideo.formatId
    const cSize = Number(combinedVideo.fileSize) || 0
    const estimatedRequiredBytes = cSize > 0 ? Math.ceil(cSize * 2.0) : null

    return {
      selector,
      type: 'combined_stream',
      formatSelector: selector,
      estimatedRequiredBytes,
      videoFormat: combinedVideo,
      audioFormat: null
    }
  }
  return null
}
