import { isTransferSize, SOURCE_SIZE } from './transferSize.js'

const DELIVERY = new Map([
  ['http', 'direct'],
  ['https', 'direct'],
  ['m3u8_native', 'native-hls'],
  ['http_dash_segments', 'native-dash'],
  ['m3u8', 'delegated']
])
const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/i
const FRAGMENT_DELIVERY = new Set(['native-hls', 'native-dash'])

function describeStream(format, role) {
  const protocol = typeof format?.protocol === 'string' ? format.protocol.trim().toLowerCase() : null
  const id = typeof format?.formatId === 'string' && SAFE_ID.test(format.formatId) &&
    !format.formatIdAmbiguous ? format.formatId : null
  const resolved = format?.[SOURCE_SIZE]
  const bytes = resolved ? resolved.bytes : isTransferSize(format?.fileSize) ? format.fileSize : null
  return {
    id,
    role,
    delivery: DELIVERY.get(protocol) ?? 'unknown',
    size: { bytes, confidence: resolved?.confidence ??
      (bytes === null ? 'unknown' : format.isApproximate ? 'estimated' : 'exact') },
    ...(format?.formatId != null && !id ? { identityAmbiguous: true } : {})
  }
}

// Metadata records expected delivery. Effective downloader selection remains a runtime fact.
// The production executor has no qualification input and always uses its original arguments.
export function describeTransfer({ video, audio, outputFormat, partial = false }) {
  const streams = outputFormat === 'mp3'
    ? [describeStream(audio, 'audio')]
    : audio
      ? [describeStream(video, 'video'), describeStream(audio, 'audio')]
      : [describeStream(video, 'combined')]
  const delivery = new Set(streams.map((stream) => stream.delivery))
  const uniqueIds = new Set(streams.map((stream) => stream.id))
  return {
    streams,
    delivery: delivery.size === 1 ? streams[0].delivery : 'mixed',
    fragmentCandidate: !partial && uniqueIds.size === streams.length && !uniqueIds.has(null) &&
      delivery.size === 1 && FRAGMENT_DELIVERY.has(streams[0].delivery)
  }
}

// Isolated qualification only. Callers must supply independent evidence about the effective
// downloader and request enforcement. The production argument builder never consumes this result.
export function qualifyFragmentConcurrency(transfer, evidence = {}) {
  const { requested, permittedSlots, nativeDownloaderVerified, authorized, downstreamEnforced,
    completeBaseline, lowerTrialQualified, underPressure, throttled } = evidence
  if (!transfer?.fragmentCandidate || authorized !== true || nativeDownloaderVerified !== true ||
      downstreamEnforced !== true || completeBaseline !== true || throttled !== false ||
      typeof underPressure !== 'boolean' ||
      ![1, 2, 4].includes(requested) || ![1, 2, 4].includes(permittedSlots) ||
      (requested === 4 && lowerTrialQualified !== true)) return null

  return underPressure ? 1 : Math.min(requested, permittedSlots)
}
