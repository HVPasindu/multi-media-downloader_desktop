const MAX_INDEX_BYTES = 256 * 1024
const MAX_BOXES = 32

// Direct publication is intentionally limited to a conventional, self-contained
// MP4 index. Other layouts continue through the established normalizing remux.
function boxes(buffer, start = 0, end = buffer.length) {
  const result = []
  while (start + 8 <= end && result.length < MAX_BOXES) {
    const size = buffer.readUInt32BE(start)
    if (size < 8 || start + size > end) return []
    result.push({ type: buffer.toString('latin1', start + 4, start + 8), data: buffer.subarray(start + 8, start + size) })
    start += size
  }
  return start === end ? result : []
}

function fields(list, required, optional = []) {
  return required.every((type) => list.some((box) => box.type === type)) &&
    list.every(({ type }) => required.includes(type) || optional.includes(type)) &&
    new Set(list.map(({ type }) => type)).size === list.length
}

const box = (list, type) => list.find((item) => item.type === type)?.data

function emptyMetadata(data) {
  const outer = boxes(data)
  if (!fields(outer, ['meta'])) return false
  const meta = box(outer, 'meta')
  if (meta.length < 4 || meta.readUInt32BE(0) !== 0) return false
  const items = boxes(meta, 4)
  return fields(items, ['hdlr', 'ilst']) && box(items, 'ilst').length === 0
}

function localDataReference(data) {
  const entries = boxes(data)
  if (!fields(entries, ['dref'])) return false
  const ref = box(entries, 'dref')
  // One self-contained URL record without any string or external target.
  return ref.length === 20 && ref.readUInt32BE(0) === 0 && ref.readUInt32BE(4) === 1 &&
    ref.readUInt32BE(8) === 12 && ref.toString('latin1', 12, 16) === 'url ' &&
    ref.readUInt32BE(16) === 1
}

function supportedSample(data, video) {
  if (data.length < 8 || data.readUInt32BE(0) !== 0 || data.readUInt32BE(4) !== 1) return false
  const entries = boxes(data, 8)
  const type = video ? 'avc1' : 'mp4a'
  if (!fields(entries, [type])) return false
  const entry = box(entries, type)
  const fixedSize = video ? 78 : 28
  if (entry.length < fixedSize || entry.readUInt16BE(6) !== 1 || (!video && entry.readUInt16BE(8) !== 0)) return false
  return video
    ? fields(boxes(entry, fixedSize), ['avcC'], ['pasp', 'colr', 'btrt'])
    : fields(boxes(entry, fixedSize), ['esds'], ['btrt'])
}

function chunkRanges(table, stream, payload) {
  const sizes = box(table, 'stsz')
  const mapping = box(table, 'stsc')
  const offsets = box(table, 'stco') ?? box(table, 'co64')
  const wide = !box(table, 'stco')
  const width = wide ? 8 : 4
  if (sizes.length < 12 || mapping.length < 20 || offsets.length < 8 ||
      [sizes, mapping, offsets].some((data) => data.readUInt32BE(0) !== 0)) return null
  const uniform = sizes.readUInt32BE(4)
  const samples = sizes.readUInt32BE(8)
  const entries = mapping.readUInt32BE(4)
  const chunks = offsets.readUInt32BE(4)
  if (!samples || Number(stream.nb_frames) !== samples || !chunks ||
      sizes.length !== (uniform ? 12 : 12 + 4 * samples) ||
      !entries || mapping.length !== 8 + 12 * entries || offsets.length !== 8 + width * chunks) return null
  const starts = []
  for (let at = 8; at < mapping.length; at += 12) {
    const first = mapping.readUInt32BE(at)
    const count = mapping.readUInt32BE(at + 4)
    if (!first || first > chunks || !count || mapping.readUInt32BE(at + 8) !== 1 ||
        first <= (starts.at(-1)?.first ?? 0) || (!starts.length && first !== 1)) return null
    starts.push({ first, count })
  }

  let sample = 0
  let group = 0
  const ranges = []
  for (let index = 0; index < chunks; index++) {
    if (starts[group + 1]?.first === index + 1) group++
    const stop = sample + starts[group].count
    if (stop > samples) return null
    const at = 8 + index * width
    const start = wide ? Number(offsets.readBigUInt64BE(at)) : offsets.readUInt32BE(at)
    let length = uniform * starts[group].count
    if (!uniform) {
      for (; sample < stop; sample++) length += sizes.readUInt32BE(12 + 4 * sample)
    }
    sample = stop
    const end = start + length
    if (!length || !Number.isSafeInteger(end) || start < payload.start || end > payload.end) return null
    ranges.push({ start, end })
  }
  return samples === sample ? ranges : null
}

function trackRanges(track, streams, payload) {
  const top = boxes(track)
  if (!fields(top, ['tkhd', 'mdia'], ['edts'])) return null
  const edits = box(top, 'edts')
  if (edits && !fields(boxes(edits), ['elst'])) return null
  const media = boxes(box(top, 'mdia'))
  if (!fields(media, ['mdhd', 'hdlr', 'minf'])) return null
  const handler = box(media, 'hdlr').toString('latin1', 8, 12)
  const video = handler === 'vide'
  if (!video && handler !== 'soun') return null
  const info = boxes(box(media, 'minf'))
  if (!fields(info, [video ? 'vmhd' : 'smhd', 'dinf', 'stbl']) ||
      !localDataReference(box(info, 'dinf'))) return null
  const table = boxes(box(info, 'stbl'))
  const has32 = Boolean(box(table, 'stco'))
  if (!fields(table, ['stsd', 'stts', 'stsc', 'stsz', has32 ? 'stco' : 'co64'],
    video ? ['ctts', 'stss', 'sdtp'] : ['sgpd', 'sbgp']) ||
      !supportedSample(box(table, 'stsd'), video)) return null
  const ranges = chunkRanges(table, video ? streams.picture : streams.audio, payload)
  return ranges && { handler, ranges }
}

async function read(handle, length, position) {
  const buffer = Buffer.alloc(length)
  return (await handle.read(buffer, 0, length, position)).bytesRead === length ? buffer : null
}

export async function isDirectEditingMp4(handle, fileSize, input, streams) {
  if (!streams.copyVideo || !streams.copyAudio || input.streams.length !== 2 ||
      !Number.isSafeInteger(fileSize) || Number(input.format.size) !== fileSize ||
      !Number.isFinite(Number(input.format.duration)) || Number(input.format.duration) <= 0 ||
      Object.keys(input.format.tags ?? {}).some((tag) => !['major_brand', 'minor_version', 'compatible_brands'].includes(tag))) return false
  let index
  let payload
  let position = 0
  for (let i = 0; i < 8 && position < fileSize; i++) {
    const header = await read(handle, 8, position)
    if (!header) return false
    const type = header.toString('latin1', 4)
    let size = header.readUInt32BE(0)
    let headerSize = 8
    if (size === 1 && type === 'mdat') {
      const extended = await read(handle, 8, position + 8)
      if (!extended) return false
      size = Number(extended.readBigUInt64BE(0))
      headerSize = 16
    }
    const end = position + size
    if (size < headerSize || !Number.isSafeInteger(end) || end > fileSize) return false
    if (type === 'ftyp' && position === 0 && size >= 16 && size <= 64) {
      const brand = await read(handle, 4, position + 8)
      if (!brand || !['isom', 'mp41', 'mp42'].includes(brand.toString('latin1'))) return false
    } else if (type === 'moov' && position > 0 && !index && size <= MAX_INDEX_BYTES) {
      index = await read(handle, size - 8, position + 8)
      if (!index) return false
    } else if (type === 'mdat' && index && !payload && end === fileSize) {
      payload = { start: position + headerSize, end }
    } else if (type !== 'free' || position === 0 || size !== 8) return false
    position = end
  }
  if (!index || !payload || position !== fileSize) return false
  const movie = boxes(index)
  const tracks = movie.filter(({ type }) => type === 'trak')
  if (tracks.length !== 2 || !fields(movie.filter(({ type }) => type !== 'trak'), ['mvhd'], ['udta'])) return false
  const metadata = box(movie, 'udta')
  if (metadata && !emptyMetadata(metadata)) return false
  const verified = tracks.map(({ data }) => trackRanges(data, streams, payload))
  if (verified.some((track) => !track) || verified[0].handler === verified[1].handler) return false
  const ordered = verified.flatMap(({ ranges }) => ranges).sort((a, b) => a.start - b.start)
  let cursor = payload.start
  for (const { start, end } of ordered) {
    if (start !== cursor) return false
    cursor = end
  }
  return cursor === payload.end
}
