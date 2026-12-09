import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { describeTransfer } from '../src/main/backend/coreModules/downloadOptimization/transferPolicy.js'
import { resolveSourceSize } from '../src/main/backend/coreModules/downloadOptimization/transferSize.js'
import { createTransferProgress, readProgressFormatId } from '../src/main/backend/coreModules/liveProgress/transferProgress.js'
import { selectEditingFormat } from '../src/main/backend/services/videoCompatibility/compatibleFormatSelector.js'
import { findOriginalMp4Source } from '../src/main/backend/services/videoCompatibility/originalSourceSelection.js'
import { getMp4ModeAvailability, getMp4ModeSize } from '../src/renderer/src/features/videoCompatibility/mp4ModeAvailability.js'
import { estimateMp3BitrateSize } from '../src/renderer/src/utils/mediaMetadata.js'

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
const movie = (fields = {}) => ({ format_id: 'v', ext: 'mp4', width: 1280, height: 720, protocol: 'https',
  vcodec: 'avc1.640028', acodec: 'mp4a.40.2', dynamic_range: 'SDR', ...fields })
const audio = (fields = {}) => ({ format_id: 'a', ext: 'm4a', protocol: 'https', vcodec: 'none',
  acodec: 'mp4a.40.2', ...fields })
const media = (formats, fields = {}, provider = 'facebook') =>
  parse({ id: 'fixture', title: 'Synthetic fixture', duration: 1182, formats, ...fields }, provider, '')

function original(analysis, quality = '720p') {
  const selection = findOriginalMp4Source(analysis.availableFormats, quality)
  return { selection, descriptor: describeTransfer({ video: selection.videoFormat, audio: selection.audioFormat }) }
}

function tracker(descriptor, retained = 0) {
  let time = 0
  const live = createTransferProgress(retained, () => time)
  live.select(descriptor)
  return {
    live,
    event(ms, id, bytes, extra = {}) {
      time = ms
      const done = live.consume({ status: 'downloading', downloaded_bytes: bytes, ...extra }, id)
      return { ...live.snapshot(), done }
    }
  }
}

test('C2-SIZE selected 720p and 1440p estimates agree with both live screenshot-like ratios', () => {
  const analysis = media([
    movie({ tbr: 2859.25 }),
    movie({ format_id: 'large', width: 2560, height: 1440, filesize_approx: 680346829 })
  ])
  const { selection, descriptor } = original(analysis)
  const card = (quality) => getMp4ModeSize(analysis, 'original', quality, getMp4ModeAvailability(analysis, 'original'))
  assert.equal(card('720p'), 'Transfer ~402.9 MB')
  assert.equal(card('best'), 'Transfer ~648.8 MB')
  assert.equal(selection.selector, 'v')
  assert.equal(selection.estimatedRequiredBytes, null)
  assert.deepEqual(descriptor.streams[0].size, { bytes: 422454188, confidence: 'estimated' })
  const { event } = tracker(descriptor)
  event(0, 'v', 58200828)
  const live = event(1000, 'v', 65435904)
  assert.equal(live.total, descriptor.streams[0].size.bytes)
  assert.equal(live.percent, 15.5)
  assert.equal(live.eta, 49)
  assert.equal(event(2000, 'v', 65493417).speed > 0, true)
  const high = tracker(original(analysis, '1440p').descriptor)
  high.event(0, 'large', 66311946)
  const highLive = high.event(1000, 'large', 71030538)
  assert.equal(highLive.confidence, 'estimated')
  assert.equal(highLive.percent, 10.4)
  assert.equal(highLive.eta, 129)
  assert.doesNotMatch(JSON.stringify(analysis.availableFormats.originalMp4), /formatId|protocol|https:|bitrate/)
})

test('C2-SIZE shared source validation, declared precedence and role-specific decimal units', () => {
  const size = (raw, role = 'combined', duration = 1.5) => resolveSourceSize(raw, role, { duration })
  assert.deepEqual(size({ filesize: 7, filesize_approx: 12, tbr: 9 }), { bytes: 7, confidence: 'exact', declaredSize: 7 })
  assert.equal(size({ filesize_approx: 12, tbr: 9 }).confidence, 'estimated')
  assert.equal(size({ tbr: 1000, vbr: 800, abr: 100 }).bytes, 187500)
  assert.equal(size({ vbr: 800, abr: 100 }).bytes, 168750)
  assert.equal(size({ vbr: 800 }).bytes, null)
  assert.equal(size({ vbr: 800, tbr: 900 }, 'video').bytes, 150000)
  assert.equal(size({ abr: 100, tbr: 110 }, 'audio').bytes, 18750)
  for (const invalid of [0, -1, NaN, Infinity, true, '2Mbps', 1e20]) {
    assert.equal(size({ tbr: invalid, filesize: invalid, filesize_approx: invalid }).bytes, null)
    assert.equal(size({ tbr: 1000 }, 'video', invalid).bytes, null)
  }
  assert.equal(size({ tbr: Number.MAX_SAFE_INTEGER }).bytes, null)
  assert.equal(size({ abr: 0.9 }, 'audio').bytes, 169)
})

test('C2-SIZE actual selected pair, duration scope, different modes and delegated MP3', () => {
  const separate = movie({ acodec: 'none', vbr: 100, duration: 10 })
  const track = audio({ abr: 20, duration: 10 })
  const analysis = media([separate, track])
  const plan = original(analysis)
  assert.equal(plan.selection.selector, 'v+a')
  assert.equal(plan.selection.estimatedRequiredBytes, null)
  assert.deepEqual(plan.descriptor.streams.map(({ size }) => size.bytes), [125000, 25000])
  assert.equal(analysis.availableFormats.originalMp4[0].sourceBytes, 150000)
  const incomplete = original(media([separate, audio()]))
  assert.equal(tracker(incomplete.descriptor).event(0, 'v', 100).total, null)
  const combined = movie({ filesize: 72000, format_id: 'compatible' })
  const competing = media([combined, separate, track])
  assert.equal(selectEditingFormat(competing.availableFormats, '720p').sourceBytes, 72000)
  assert.equal(competing.availableFormats.originalMp4[0].sourceBytes, 150000)
  assert.equal(original(media([movie({ tbr: 100 })], { _type: 'playlist' })).descriptor.streams[0].size.bytes, null)
  assert.equal(original(media([movie({ tbr: 100 }), movie({ format_id: 'low', height: 480, duration: 9 })], { duration: null })).descriptor.streams[0].size.bytes, null)
  assert.match(estimateMp3BitrateSize(analysis, 320), /^~/)
  assert.equal(tracker(describeTransfer({ outputFormat: 'mp3' })).event(0, 'audio', 100).total, null)
})

test('C2-SIZE equivalent-resource evidence is private, approximate and rejects conflicts', () => {
  const url = 'https://direct.example.invalid/fixture?synthetic=1'
  const donor = movie({ format_id: 'donor', url, filesize: 123456 })
  const selected = movie({ url })
  const identical = media([donor, selected])
  assert.deepEqual(identical.availableFormats.originalMp4[0],
    { quality: '720p', sourceBytes: 123456, sourceBytesIsEstimate: true })
  assert.equal(selectEditingFormat(identical.availableFormats, '720p').sourceBytes, 123456)
  assert.doesNotMatch(JSON.stringify(identical), /direct\.example\.invalid|synthetic=1/)
  for (const comparing of [
    [donor, movie({ url: url + '&other=1' })],
    [donor, movie({ url, protocol: 'm3u8_native' })],
    [donor, movie({ format_id: 'conflict', url, filesize: 200000 }), selected],
    [{ ...donor, tbr: 650 }, movie({ format_id: 'conflict', url, tbr: 500 }), selected],
    [donor, movie({ url, http_headers: {} })]
  ]) {
    assert.equal(media(comparing).availableFormats.originalMp4[0].sourceBytes, null)
  }
})

test('C2-EVID native refinement preserves exact evidence and valid rate, invalid totals become unknown', () => {
  const { event } = tracker(describeTransfer({ video: { formatId: 'v', fileSize: 1000 } }))
  assert.equal(event(0, 'v', 100, { total_bytes_estimate: 1100 }).total, 1000)
  assert.equal(event(500, 'v', 200, { total_bytes: 1200 }).speed, 200)
  const smaller = event(800, 'v', 200, { total_bytes: 900 })
  assert.equal(smaller.total, 900)
  assert.equal(smaller.confidence, 'exact')
  assert.equal(smaller.speed, 200)
  assert.equal(smaller.eta, 4)
  assert.equal(event(1100, 'v', 200, { total_bytes: 180 }).total, null)
  assert.equal(event(1400, 'v', 250, { total_bytes: 800 }).total, 800)
  const unknown = tracker(describeTransfer({ outputFormat: 'mp3' }))
  assert.equal(unknown.event(0, 'a', 10).confidence, 'unknown')
  assert.equal(unknown.event(300, 'a', 20, { total_bytes_estimate: 40 }).confidence, 'estimated')
  const reached = unknown.event(600, 'a', 30, { total_bytes_estimate: 30 })
  assert.equal(reached.percent, 99.9)
  assert.equal(reached.done, false)
  assert.equal(unknown.event(900, 'a', 31).total, null)
  const final = unknown.event(1200, 'a', 32, { status: 'finished' })
  assert.equal(final.confidence, 'exact')
  assert.equal(final.total, 32)
  assert.equal(final.finished, false)
  assert.equal(final.done, true)
  unknown.live.finish('converting_audio')
  assert.equal(unknown.live.snapshot().percent, 100)
})

test('C2-ID covered missing-ID observations recover without double counting or rate spikes', () => {
  const pair = describeTransfer({ video: { formatId: 'v', fileSize: 1000, protocol: 'm3u8_native' },
    audio: { formatId: 'a', fileSize: 400 } })
  const t = tracker(pair)
  assert.equal(t.event(0, null, 30).total, null)
  assert.equal(t.event(300, 'v', 300).total, null)
  assert.equal(t.event(600, 'a', 20).total, null)
  const recovered = t.event(900, 'a', 35)
  assert.equal(recovered.total, 1400)
  assert.equal(recovered.bytes, 335)
  assert.equal(recovered.speed, null)
  assert.equal(recovered.done, false)
  assert.equal(t.event(1200, 'a', 35).bytes, 335)
  assert.equal(t.event(1500, 'a', 65).speed, 50)
  assert.equal(t.event(1800, 'v', 1000, { status: 'finished' }).done, false)
  assert.equal(t.event(2100, 'a', 400, { status: 'finished' }).done, true)
  assert.equal(t.live.snapshot().finished, false)
  assert.equal(t.live.snapshot().percent, 99.9)
  const sole = tracker(describeTransfer({ video: { formatId: 'v', fileSize: 500 } }))
  assert.equal(sole.event(0, null, 50).total, 500)
  assert.equal(sole.event(350, 'v', 100).total, 500)
})

test('C2-ID conflicting, malformed, duplicate, reset and unresolved observations remain conservative', () => {
  const v = { formatId: 'v', fileSize: 1000 }
  const a = { formatId: 'a', fileSize: 100 }
  const bad = 'APPLAN2_FORMAT:"unsafe/id" APPLAN2_PROGRESS:{}'
  assert.equal(readProgressFormatId(bad, bad.indexOf('APPLAN2_PROGRESS:')), false)
  const single = tracker(describeTransfer({ video: v }))
  assert.equal(single.event(0, false, 100).total, null)
  assert.equal(single.event(300, 'v', 200).total, null)
  const duplicate = tracker(describeTransfer({ video: v, audio: { ...a, formatId: 'v' } }))
  assert.equal(duplicate.event(0, 'v', 100).total, null)
  const reset = tracker(describeTransfer({ video: v }))
  reset.event(0, 'v', 100)
  assert.equal(reset.event(300, 'v', 90).total, null)
  assert.equal(reset.event(600, 'v', 110).bytes, 110)
  const unresolved = tracker(describeTransfer({ video: v, audio: a }))
  unresolved.event(0, null, 900)
  unresolved.event(300, 'v', 950)
  assert.equal(unresolved.event(600, 'a', 100, { status: 'finished' }).total, null)
  assert.equal(unresolved.event(900, 'v', 1000, { status: 'finished' }).done, false)
  assert.equal(tracker(describeTransfer({ video: v })).event(0, 'v', 100).total, 1000)
})
