import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { selectEditingFormat } from '../src/main/backend/services/videoCompatibility/compatibleFormatSelector.js'
import { createEditingProgress } from '../src/main/backend/services/videoCompatibility/editingProgress.js'
import { getMp4ModeSize, getMp4ModeAvailability } from '../src/renderer/src/features/videoCompatibility/mp4ModeAvailability.js'
import { normalizeDownloadJob } from '../src/renderer/src/utils/downloadPresentation.js'
import { estimateMp3BitrateSize, formatBytes } from '../src/renderer/src/utils/mediaMetadata.js'

const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === 'electron') return { url: 'data:text/javascript,export const app = {}', shortCircuit: true }
    return next(id, context)
  }
})
let parse
try {
  ({ parseMediaMetadata: parse } = await import('../src/main/backend/services/mediaAnalyzerService.js'))
} finally {
  hooks.deregister()
}

const movie = (fields = {}) => ({ format_id: 'main', ext: 'mp4', width: 606, height: 1078,
  vcodec: 'avc1.640028', acodec: 'mp4a.40.2', protocol: 'https', dynamic_range: 'SDR', ...fields })
const audio = (fields = {}) => ({ format_id: 'audio', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', ...fields })
const media = (formats, duration = 10, platform = 'future-fixture') => parse({
  id: 'offline', title: 'Offline fixture', duration, formats
}, platform, '')
const plan = (formats, duration) => selectEditingFormat(media(formats, duration).availableFormats, '1078p')
const size = (formats, duration) => {
  const selected = plan(formats, duration)
  return [selected.sourceBytes, selected.sourceBytesIsEstimate]
}

test('R3-SIZE-001–004,010–011,015,020 exact sizes and role-aware combined estimates', () => {
  assert.deepEqual(size([movie({ filesize: 7, filesize_approx: 8, tbr: 100 })]), [7, false])
  assert.deepEqual(size([movie({ filesize_approx: 8, tbr: 100 })]), [8, true])
  assert.deepEqual(size([movie({ tbr: 1000, vbr: 900, abr: 128 })]), [1250000, true])
  assert.deepEqual(size([movie({ vbr: 900, abr: 100 })]), [1250000, true])
  assert.deepEqual(size([movie({ vbr: 900 })]), [null, null])
  assert.deepEqual(size([movie({ duration: 1.5, tbr: 1000 })], null), [187500, true])
  for (const malformed of [0, -1, Infinity, NaN, '17', 1e18]) {
    assert.deepEqual(size([movie({ filesize: malformed, filesize_approx: malformed, tbr: malformed })]), [null, null])
  }
  assert.deepEqual(size([movie({ tbr: Number.MAX_SAFE_INTEGER })]), [null, null])
  assert.equal(plan([movie({ tbr: 1000 })]).estimatedRequiredBytes, null)
})

test('R3-SIZE-005–009,012–014 selected pairs and conservative fallback evidence', () => {
  const video = (fields = {}) => movie({ acodec: 'none', ...fields })
  assert.deepEqual(size([video({ filesize: 20 }), audio({ filesize: 7 })]), [27, false])
  assert.deepEqual(size([video({ vbr: 900 }), audio({ abr: 100 })]), [1250000, true])
  assert.deepEqual(size([video({ filesize: 20 }), audio({ abr: 100 })]), [125020, true])
  assert.deepEqual(size([video({ filesize: 20 }), audio()]), [null, null])
  assert.deepEqual(size([video({ filesize: Number.MAX_SAFE_INTEGER }), audio({ filesize: 1 })]), [null, null])
  assert.deepEqual(size([video({ vbr: 900 }), audio({ abr: 100 })], null), [null, null])
  const hint = Buffer.from(JSON.stringify({ duration_s: 10, bitrate: 6200000 })).toString('base64url')
  const url = 'https://fixture.fbcdn.net/clip?efg=' + hint
  assert.deepEqual(size([movie({ url })], null), [7750000, true])
  assert.deepEqual(size([movie({ url: url.replace('fbcdn.net', 'example.invalid') })], null), [null, null])
  const same = 'https://media.example.invalid/shared'
  const sibling = movie({ format_id: 'same', filesize: 160000, url: same })
  assert.equal(plan([sibling, movie({ url: same })]).videoFormatId, 'main')
  assert.deepEqual(size([sibling, movie({ url: same })]), [160000, true])
  assert.deepEqual(size([sibling, movie({ url: same + '/other', protocol: 'm3u8_native' })]), [null, null])
  assert.doesNotMatch(JSON.stringify(media([sibling, movie({ url: same })])), /example\.invalid/)
})

test('R3-SIZE-016–021 mode, best and selected-resolution labels reflect the current analysis', () => {
  const source = media([
    movie({ tbr: 6200 }),
    movie({ format_id: 'original', filesize: 4000000, vcodec: 'av01.0.01M.08' }),
    movie({ format_id: 'low', height: 480, width: 272, filesize: 1048576 })
  ], 10, 'instagram')
  const label = (item, mode, quality) => getMp4ModeSize(item, mode, quality, getMp4ModeAvailability(item, mode))
  assert.equal(label(source, 'editing', 'best'), 'Transfer ~7.4 MB')
  assert.equal(label(source, 'editing', '480p'), 'Transfer 1 MB')
  assert.notEqual(label(source, 'original', 'best'), label(source, 'editing', 'best'))
  assert.equal(label(source, 'original', 'best'), 'Transfer 3.8 MB')
  assert.equal(label(media([movie()]), 'editing', 'best'), 'Transfer size unavailable')
  assert.deepEqual(source.audioOptions, ['mp3'])
  assert.deepEqual([128, 192, 320].map((bitrate) => estimateMp3BitrateSize(source, bitrate)),
    [160000, 240000, 400000].map((bytes) => '~' + formatBytes(bytes)))
  assert.deepEqual(media([audio()]).availableFormats.editingMp4, [])
})

test('R3-PROG-003–007,016 FFmpeg timestamps are safe, throttled, monotonic and per attempt', () => {
  let clock = 0
  const seen = []
  const consume = createEditingProgress('10.0', (value) => seen.push(value), () => clock)
  for (const line of ['out_time_ms=9000', 'out_time_us=-1', 'out_time_us=N/A', 'out_time_us=9999999999999999']) consume(line)
  consume('out_time_us=1000000')
  consume('out_time_us=2000000')
  clock = 250
  consume('out_time_us=500000')
  consume('out_time_us=6500000')
  clock = 500
  consume('out_time_us=12000000')
  createEditingProgress(null, () => assert.fail('unknown duration'))('out_time_us=3')
  createEditingProgress(10, (value) => seen.push(value))('out_time_us=3000000')
  assert.deepEqual(seen, [10, 65, 99, 30])
})

test('R3-PROG-001–002,008,014,019–020 projection distinguishes transfer bytes and final file', () => {
  const job = { id: 1, status: 'downloading', output_format: 'mp4', video_download_mode: 'editing',
    progress: 99, total_bytes: 1048576, downloaded_bytes: 1048576 }
  const active = normalizeDownloadJob({ ...job, processing: { stage: 'converting_video', percent: 65 } })
  assert.deepEqual(active.processing, { label: 'Converting video', percent: 65, transfer: 'Download finished — 1 MB' })
  assert.equal(active.downloadedBytes, 1048576)
  assert.equal(active.etaDisplay, null)
  const complete = normalizeDownloadJob({ ...job, status: 'completed', progress: 100,
    file: { file_size: 2097152 }, processing: { stage: 'saving' } })
  assert.equal(complete.processing, null)
  assert.equal(complete.progressText, '2 MB')
  assert.equal(normalizeDownloadJob({ ...job, output_format: 'mp3', video_download_mode: null }).processing, null)
  assert.equal(normalizeDownloadJob({ ...job, video_download_mode: 'original' }).processing, null)
  assert.equal(normalizeDownloadJob({ ...job, status: 'queued' }).processing, null)
})
