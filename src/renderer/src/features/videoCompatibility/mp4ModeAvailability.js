import { estimateMp4QualitySize, extractMp4Qualities, formatBytes } from '../../utils/mediaMetadata.js'

export function getMp4ModeAvailability(media, mode) {
  if (mode === 'original') {
    const projection = media?.availableFormats?.originalMp4
    return { known: true, qualities: extractMp4Qualities(media),
      entries: new Map((Array.isArray(projection) ? projection : []).map((entry) => [entry.quality, entry])) }
  }
  const projection = media?.availableFormats?.editingMp4
  if (!Array.isArray(projection)) return { known: false, qualities: [], entries: new Map() }
  const entries = new Map(projection
    .filter((entry) => typeof entry?.quality === 'string' && /^\d+p$/.test(entry.quality) &&
      (entry.status === 'eligible' || entry.status === 'provisional'))
    .map((entry) => [entry.quality, entry]))
  const qualities = [...entries.keys()].sort((a, b) => parseInt(b, 10) - parseInt(a, 10))
  return { known: true, qualities, entries }
}

export function resolveModeQuality(selection, qualities) {
  if (selection === 'best') return qualities[0] ?? null
  return qualities.includes(selection) ? selection : null
}

export function getMp4ModeSize(media, mode, quality, availability) {
  if (mode === 'original' && !Array.isArray(media?.availableFormats?.originalMp4)) {
    const estimate = estimateMp4QualitySize(media, quality)
    return estimate === 'Size unavailable' ? 'Transfer size unavailable' : 'Size hint ' + estimate
  }
  const requested = resolveModeQuality(quality, availability.qualities)
  const entry = availability.entries.get(requested)
  const bytes = entry?.sourceBytes
  return Number.isSafeInteger(bytes) && bytes > 0
    ? 'Transfer ' + (entry.sourceBytesIsEstimate === false ? '' : '~') + formatBytes(bytes)
    : 'Transfer size unavailable'
}
