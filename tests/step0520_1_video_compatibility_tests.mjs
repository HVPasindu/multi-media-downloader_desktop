import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { normalizeDownloadJob } from '../src/renderer/src/utils/downloadPresentation.js'
import {
  normalizeCodec,
  selectEditingFormat
} from '../src/main/backend/services/videoCompatibility/compatibleFormatSelector.js'
import {
  editingConversionArgs,
  inspectEditingStreams,
  requireEditingExecutable,
  verifyEditingOutput
} from '../src/main/backend/services/videoCompatibility/editingMedia.js'
import {
  isEditingJob,
  normalizeVideoDownloadMode
} from '../src/main/backend/services/videoCompatibility/videoDownloadMode.js'

const check = (ids, description, run) => test('CODEC-' + ids + ' ' + description, run)

const video = (overrides = {}) => ({
  formatId: '137', quality: '360p', height: 360, width: 640, videoCodec: 'avc1.640028',
  audioCodec: 'mp4a.40.2', audioIncluded: true, fileSize: 100, ...overrides
})
const audio = (overrides = {}) => ({
  formatId: '140', audioCodec: 'mp4a.40.2', fileSize: 20, ...overrides
})
const select = (videos, tracks = [], quality = '360p') =>
  selectEditingFormat({ mp4Formats: videos, audioFormats: tracks }, quality)
const unavailable = { code: 'FORMAT_UNAVAILABLE' }
const incompatible = { code: 'EDITING_PROFILE_UNAVAILABLE' }
const probe = (videoOverrides = {}, audioOverrides = {}) => ({
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
  streams: [
    {
      index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High',
      height: 360, width: 640, pix_fmt: 'yuv420p', ...videoOverrides
    },
    { index: 1, codec_type: 'audio', codec_name: 'aac', profile: 'LC', ...audioOverrides }
  ]
})

for (const [id, actual, expected] of [
  ['001', 'avc1.640028', 'h264'], ['002', 'h264', 'h264'], ['003', 'av01.0.08M.08', 'av1'],
  ['004', 'av1', 'av1'], ['005', 'vp09.00.10.08', 'vp9'], ['006', 'hvc1.1.6.L120.B0', 'hevc'],
  ['007', 'hev1', 'hevc'], ['008', 'mp4a.40.2', 'aac'], ['009', 'opus', 'opus']
]) {
  check(id, 'recognizes ' + actual, () => assert.equal(normalizeCodec(actual), expected))
}
check('010', 'safely distinguishes missing, absent, unknown and mp4a families', () => {
  assert.deepEqual(
    [null, undefined, '', 'none', 'unknown', 'fake-av01', 'mp4a.69', 'vp08', 'h265', 'aac', 'mp3']
      .map(normalizeCodec),
    ['missing', 'missing', 'missing', 'none', 'unknown', 'unknown', 'unknown', 'vp8', 'hevc', 'aac', 'mp3']
  )
})
check('011', 'combined compatible streams use an exact ID filter', () => {
  const plan = select([video()])
  assert.equal(plan.selector, 'b[format_id=137]')
  assert.equal(plan.convertVideo, false)
  assert.equal(plan.convertAudio, false)
})
check('012', 'separate compatible streams use exact IDs', () => {
  const plan = select([video({ audioIncluded: false })], [audio()])
  assert.equal(plan.selector, 'bv[format_id=137]+ba[format_id=140]')
  assert.equal(plan.combined, false)
  assert.ok(plan.estimatedRequiredBytes >= 4 * 120)
})
check('013', 'compatible source wins over later AV1 format', () => {
  assert.equal(select([video(), video({ formatId: 'av', videoCodec: 'av01' })]).videoFormatId, '137')
})
for (const [id, videoCodec, audioCodec, convertVideo, convertAudio] of [
  ['014', 'av01', 'aac', true, false], ['015', 'vp09', 'opus', true, true],
  ['016', 'hvc1', 'aac', true, false], ['017', 'avc1', 'opus', false, true]
]) {
  check(id, 'stream conversion plan for ' + videoCodec + '/' + audioCodec, () => {
    const plan = select([video({ videoCodec, audioCodec })])
    assert.deepEqual([plan.convertVideo, plan.convertAudio, plan.requiresInspection], [
      convertVideo, convertAudio, true
    ])
  })
}
check('018', 'unsafe and missing IDs cannot form selectors', () => {
  for (const formatId of [null, '', '137+140', '137/other', 'a'.repeat(81)]) {
    assert.throws(() => select([video({ formatId })]), unavailable)
  }
  assert.equal(select([video({ formatId: 'best' })]).selector, 'b[format_id=best]')
})
check('019', 'ambiguous IDs remain unavailable', () => {
  assert.throws(() => select([video(), video({ videoCodec: 'av01' })]), unavailable)
  assert.throws(() => select([video({ formatIdAmbiguous: true })]), unavailable)
  assert.throws(() => select([video({ audioIncluded: false })], [audio({ formatId: '137' })]), unavailable)
})
check('020', 'unknown codec and guessed audio are not treated as compatible', () => {
  assert.throws(() => select([video({ videoCodec: 'invented' })]), unavailable)
  assert.throws(() => select([video({ audioIncluded: false })], [audio({ audioCodecInferred: true })]), unavailable)
  assert.throws(() => select([video({ videoDynamicRange: 'HDR10' })]), unavailable)
})
check('021', 'exact requested height and width retained', () => {
  assert.deepEqual([select([video()]).width, select([video()]).height], [640, 360])
})
check('022', 'vertical dimensions preserved', () => {
  const plan = select([video({ width: 360, height: 640, quality: '640p' })], [], '640p')
  assert.deepEqual([plan.width, plan.height], [360, 640])
  assert.equal(verifyEditingOutput(probe({ width: 360, height: 640 }), 640, 360), true)
})
check('023', 'no lower resolution fallback', () => {
  assert.throws(() => select([video()], [], '720p'), unavailable)
})
check('035', 'HDR, full range, rotation and 10-bit are explicitly declined', () => {
  for (const variant of [
    { pix_fmt: 'yuv420p10le' }, { color_primaries: 'bt2020' },
    { color_transfer: 'smpte2084' }, { color_transfer: 'arib-std-b67' }, { color_range: 'pc' },
    { tags: { rotate: '90' } }, { field_order: 'tt' },
    { side_data_list: [{ side_data_type: 'Mastering display metadata' }] }
  ]) {
    assert.throws(() => inspectEditingStreams(probe(variant), 360), incompatible)
  }
})
check('036', 'unresolved or nonabsolute tool is a controlled failure', async () => {
  await assert.rejects(() => requireEditingExecutable('ffmpeg', 'FFMPEG_NOT_FOUND'), {
    code: 'FFMPEG_NOT_FOUND'
  })
})
check('039', 'H.264/AAC profile accepted', () => assert.equal(verifyEditingOutput(probe(), 360, 640), true))
for (const [id, picture, sound] of [
  ['040', { codec_name: 'av1' }], ['041', { codec_name: 'vp9' }], ['042', {}, { codec_name: 'opus' }]
]) {
  check(id, 'valid streams with wrong promised codecs fail profile', () => {
    assert.throws(() => verifyEditingOutput(probe(picture, sound), 360), incompatible)
  })
}
for (const [id, streams] of [['043', [probe().streams[1]]], ['044', [probe().streams[0]]]]) {
  check(id, 'missing required stream rejected', () => {
    assert.throws(() => verifyEditingOutput({ ...probe(), streams }, 360), incompatible)
  })
}
check('045', 'attached art alone is not real video', () => {
  assert.throws(() => verifyEditingOutput(probe({ disposition: { attached_pic: 1 } }), 360), incompatible)
})
check('046', 'invalid container or wrong dimensions are rejected', () => {
  assert.throws(() => verifyEditingOutput({ ...probe(), format: { format_name: 'matroska' } }, 360), incompatible)
  assert.throws(() => verifyEditingOutput(probe(), 720, 640), incompatible)
  assert.throws(() => verifyEditingOutput(probe(), 360, 360), incompatible)
})
check('050–056', 'mode validation and stored legacy/MP3 behavior', () => {
  assert.equal(normalizeVideoDownloadMode('mp4', 'editing'), 'editing')
  assert.equal(normalizeVideoDownloadMode('mp4', 'original'), 'original')
  assert.equal(normalizeVideoDownloadMode('mp4'), 'original')
  for (const value of [null, 'AV1', {}, '']) {
    assert.throws(() => normalizeVideoDownloadMode('mp4', value), TypeError)
  }
  assert.equal(normalizeVideoDownloadMode('mp3', {}), null)
  assert.equal(isEditingJob({ output_format: 'mp4', video_download_mode: 'editing' }), true)
  assert.equal(isEditingJob({ output_format: 'mp4', video_download_mode: null }), false)
  assert.equal(isEditingJob({ output_format: 'mp3', video_download_mode: 'editing' }), false)
})
check('078–079', 'structured command is local, bounded by file paths and never overwrites', () => {
  const args = editingConversionArgs('owned-input.mp4', 'new-output.mp4', inspectEditingStreams(probe(), 360))
  assert.ok(args.includes('-n'))
  assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'file')
  assert.equal(args[args.indexOf('-enable_drefs') + 1], '0')
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy')
  assert.equal(args[args.indexOf('-c:a') + 1], 'copy')
  assert.equal(args.at(-1), 'new-output.mp4')
})

test('D1.1 dispatch uses fast only for the qualified source and existing four-thread lease', () => {
  const picture = { codec_name: 'vp9', width: 1280, height: 720,
    r_frame_rate: '24/1', avg_frame_rate: '24/1' }
  const lease = { decoder: 4, encoder: 4, filters: 1, audioEncoder: 0 }
  const source = inspectEditingStreams(probe(picture), 720, 1280)
  const legacy = editingConversionArgs('source.mp4', 'output.mp4', source, true, 4)
  const baseline = editingConversionArgs('source.mp4', 'output.mp4', source, true, lease)
  assert.equal(legacy[legacy.indexOf('-preset') + 1], 'medium')
  assert.equal(baseline[baseline.indexOf('-preset') + 1], 'fast')
  assert.equal(baseline[baseline.indexOf('-c:a') + 1], 'copy')
  assert.equal(baseline[baseline.indexOf('-crf') + 1], '19')
  assert.equal(baseline[baseline.indexOf('-fps_mode') + 1], 'passthrough')
  assert.ok(baseline.includes('-progress'))
  assert.ok(baseline.includes('-n'))

  for (const [video, audio, budget] of [
    [{ ...picture, codec_name: 'av1' }, {}, lease],
    [{ ...picture, width: 720, height: 1280 }, {}, lease],
    [{ ...picture, avg_frame_rate: '0/0' }, {}, lease],
    [picture, { codec_name: 'opus' }, lease],
    [picture, {}, { ...lease, decoder: 3 }],
    [picture, {}, { ...lease, encoder: 3 }],
    [picture, {}, { ...lease, filters: 0 }]
  ]) {
    const streams = inspectEditingStreams(probe(video, audio), video.height, video.width)
    const args = editingConversionArgs('source.mp4', 'output.mp4', streams, true, budget)
    assert.equal(args[args.indexOf('-preset') + 1], 'medium')
  }
})

const hookPath = '../src/renderer/src/hooks/useDownloadDuplicateGuard.js'
check('086–087', 'actual duplicate guard sends MP4 mode and drops stale responses', async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const stub = specifier === 'react'
        ? 'export const useCallback = null, useEffect = null, useState = null'
        : specifier === '../services/downloadsApi'
          ? 'export const checkDownloadDuplicate = null'
          : null
      if (stub) return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true }
      return next(specifier, context)
    }
  })
  let Coordinator
  try {
    Coordinator = (await import(hookPath)).DuplicateGuardCoordinator
  } finally {
    hooks.deregister()
  }
  const requests = []
  const coordinator = new Coordinator({
    checkApiFn: (payload) => new Promise((resolve) => requests.push({ payload, resolve }))
  })
  const input = {
    mediaItemId: 1, selectedFormat: 'mp4', selectedVideoQuality: 'best',
    mp4Qualities: ['360p'], highestAvailableQuality: '360p'
  }
  const editing = coordinator.executeCheck({ ...input, videoDownloadMode: 'editing' })
  coordinator.invalidateSelection()
  const original = coordinator.executeCheck({ ...input, videoDownloadMode: 'original' })
  assert.deepEqual(requests.map(({ payload }) => payload.videoDownloadMode), ['editing', 'original'])
  requests[1].resolve({ ok: true, data: { duplicate: false } })
  await original
  requests[0].resolve({ ok: true, data: { duplicate: true, data: { id: 9 } } })
  await editing
  assert.equal(coordinator.getState().isDuplicate, false)
  const mp3 = coordinator.executeCheck({ ...input, selectedFormat: 'mp3', videoDownloadMode: 'editing' })
  assert.deepEqual(requests[2].payload, { mediaItemId: 1, outputFormat: 'mp3', audioBitrateKbps: 192 })
  requests[2].resolve({ ok: true, data: { duplicate: false } })
  await mp3
})
check('081–085,090–092', 'selector source contract and exact controls', async () => {
  const selector = await readFile(new URL(
    '../src/renderer/src/features/videoCompatibility/VideoCompatibilitySelector.jsx', import.meta.url
  ), 'utf8')
  const page = await readFile(new URL('../src/renderer/src/pages/DownloaderPage.jsx', import.meta.url), 'utf8')
  assert.match(selector, /Editing & Playback/)
  assert.match(selector, /Original Quality/)
  assert.match(selector, /type="radio"/)
  assert.match(selector, /sm:grid-cols-2/)
  assert.match(selector, /aria-describedby/)
  assert.match(page, /setVideoDownloadMode\] = useState\('editing'\)/)
  assert.match(page, /selectedFormat === 'mp4' && \(\s+<VideoCompatibilitySelector/)
  assert.match(page, /quality: resolvedQuality,\s+videoDownloadMode/)
})

check('093–094', 'existing presentation emits a local processing message without false transfer', () => {
  const job = { id: 1, status: 'downloading', output_format: 'mp4', quality: '360p',
    video_download_mode: 'editing', progress: 99, downloaded_bytes: 2400 }
  const result = normalizeDownloadJob(job)
  assert.equal(result.statusText, 'Preparing video for editing and playback...')
  assert.equal(result.speedText, null)
  assert.equal(result.downloadedBytes, 2400)
  assert.equal(result.progress, 99)
  assert.equal(normalizeDownloadJob({ ...job, status: 'completed' }).statusText, 'Completed')
})
