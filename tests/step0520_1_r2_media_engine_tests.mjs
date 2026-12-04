import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import { detectPlatform } from '../src/main/backend/providers/providerManager.js'
import {
  getAnalysisToolchainIdentity, inspectEngineDiagnostics
} from '../src/main/backend/services/mediaEngineCompatibility.js'
import {
  isExactEditingSelector, selectEditingFormat
} from '../src/main/backend/services/videoCompatibility/compatibleFormatSelector.js'
import {
  editingConversionArgs, inspectEditingStreams, verifyEditingOutput
} from '../src/main/backend/services/videoCompatibility/editingMedia.js'

const root = resolve('resources/bin/win32-x64')
const engine = resolve(root, 'yt-dlp.exe')
const node = 'node:' + resolve(root, 'node.exe')
const otherIdentity = resolve(root, 'ffprobe.exe') // Filesystem identity only; process is mocked.
const warning = '[youtube] TypeError: a.addOnDisposeCallback is not a function\n' +
  '[youtube] Signature solving failed: Some formats may be missing.\n'
const sourceUrl = 'https://youtube.com/offline-r2-analysis'
const picture = (height = 360, extra = {}) => ({
  format_id: '18', ext: 'mp4', height, width: height * 2, vcodec: 'avc1.640028',
  acodec: 'mp4a.40.2', dynamic_range: 'SDR', ...extra
})
const raw = (formats = [picture()]) => ({ id: 'fixture', title: 'Offline fixture', formats })
let stderr
let failure
const calls = []
globalThis.r2AnalysisProcess = async (executable, args) => {
  calls.push({ executable, args })
  if (failure) throw failure
  return { stdout: JSON.stringify(raw()), stderr }
}
const guard = registerHooks({ resolve(id, ctx, next) {
  const stub = id === 'electron' ? 'export const app={}' :
    id === 'node:child_process' && ctx.parentURL?.endsWith('/mediaAnalyzerService.js')
      ? 'export function execFile() { throw Error("Native process blocked") }; ' +
        "execFile[Symbol.for('nodejs.util.promisify.custom')]=(...args)=>globalThis.r2AnalysisProcess(...args)"
      : null
  return stub ? { url:'data:text/javascript,' + encodeURIComponent(stub), shortCircuit:true } : next(id,ctx)
}})
let analyzeMedia, parseMediaMetadata, clearMediaAnalysisCache
try {
  ({ analyzeMedia, parseMediaMetadata, clearMediaAnalysisCache } =
    await import('../src/main/backend/services/mediaAnalyzerService.js'))
} finally { guard.deregister() }

test('R2-001 recognizes the solver warning separately from source refusal', () => {
  assert.deepEqual(inspectEngineDiagnostics(warning, 'youtube'), {
    solverFailed: true, formatsMayBeMissing: true, formatUnavailable: false
  })
  assert.equal(inspectEngineDiagnostics('n challenge solving failed', 'facebook').solverFailed, false)
  assert.equal(inspectEngineDiagnostics('Requested format is not available', 'twitter').formatUnavailable, true)
})

test('R2-005–008,029 actual analyzer uses partial-cache TTL, shares toolchain and suppresses raw diagnostics', async (t) => {
  clearMediaAnalysisCache()
  const warnings = t.mock.method(console, 'warn', () => {})
  const clock = t.mock.method(Date, 'now', () => 500000)
  const selected = { executablePath: engine, jsRuntimeOption: node }
  stderr = warning + ' private-placeholder'
  const analysis = () => analyzeMedia(sourceUrl, { toolchain: selected })
  const initial = await analysis()
  assert.equal(initial.extractionStatus.code, 'PROVIDER_JAVASCRIPT_FAILED')
  assert.deepEqual(initial.availableFormats.editingMp4.map((e) => e.status), ['provisional'])
  assert.equal(selectEditingFormat(initial.availableFormats, '360p', { partialExtraction: true }).selector, '18')
  assert.equal(await analysis(), initial)
  assert.equal(calls.length, 1)
  assert.ok(!JSON.stringify(initial).includes('private-placeholder'))
  assert.ok(!JSON.stringify(warnings.mock.calls.map((c) => c.arguments)).includes('private-placeholder'))

  clock.mock.mockImplementation(() => 521000)
  assert.notEqual(await analysis(), initial)
  assert.equal(calls.length, 2)

  stderr = '[youtube] informational warning'
  const [first, second] = await Promise.all([
    analyzeMedia(sourceUrl, { toolchain: selected, refreshPartial: true }),
    analyzeMedia(sourceUrl, { toolchain: selected, refreshPartial: true })
  ])
  assert.equal(first, second)
  assert.equal(first.extractionStatus, undefined)
  assert.equal(calls.length, 3)
  assert.equal(await analyzeMedia(sourceUrl, { toolchain: selected, refreshPartial: true }), first)
  assert.equal(calls.length, 3)
  await analyzeMedia(sourceUrl, { toolchain: { ...selected, executablePath: otherIdentity } })
  assert.equal(calls.length, 4)
  assert.notEqual(await getAnalysisToolchainIdentity(engine, node), await getAnalysisToolchainIdentity(otherIdentity, node))
  assert.equal(calls[0].executable, engine)
  assert.deepEqual(calls[0].args.slice(0, 2), ['--js-runtimes', node])

  clearMediaAnalysisCache()
  failure = { stderr: warning + 'Requested format is not available. private-placeholder' }
  try {
    await assert.rejects(analysis, { code: 'MEDIA_ENGINE_PARTIAL_FORMATS' })
    assert.ok(!JSON.stringify(warnings.mock.calls.map((c) => c.arguments)).includes('private-placeholder'))
  } finally { failure = null }
})

const providers = [
  ['youtube', 'youtube.com', [picture(144, { format_id:'160', acodec:'none' }),
    picture(1080, { format_id:'137', acodec:'none', vcodec:'av01.0.08M.08' }),
    { format_id:'140', ext:'m4a', vcodec:'none', acodec:'mp4a.40.2' }], 1080, '137+140'],
  ['facebook', 'facebook.com', [picture(480,{format_id:'sd', protocol:'https'})], 480, 'all[format_id=sd]'],
  ['instagram','instagram.com',[picture(1280,{format_id:'dash_1',width:720})],1280,'all[format_id=dash_1]'],
  ['tiktok','tiktok.com',[picture(960,{format_id:'h264_540p',width:540})],960,'all[format_id=h264_540p]'],
  ['twitter','x.com',[picture(540,{format_id:'hls-1100',width:960,protocol:'m3u8_native'})],540,'all[format_id=hls-1100]']
]
for (const [id, host, formats, height, exact] of providers) {
  test('R2-MP shared capability normalization for ' + id, () => {
    const url = 'https://' + host + '/offline-r2-fixture'
    assert.equal(detectPlatform(url), id)
    const media = parseMediaMetadata(raw(formats), id, url)
    const quality = height + 'p'
    assert.ok(media.audioOptions.includes('mp3'))
    assert.ok(media.availableFormats.mp4Qualities.includes(quality))
    assert.ok(media.availableFormats.editingMp4.some((item) => item.quality === quality))
    const plan = selectEditingFormat(media.availableFormats, quality, { partialExtraction: true })
    assert.equal(plan.selector, exact)
    assert.equal(plan.height, height)
    assert.equal(plan.width, formats.find((format) => format.height === height).width)
    assert.equal(plan.mode, 'editing')
    assert.equal(isExactEditingSelector(plan.selector), true)
    assert.throws(() => selectEditingFormat(media.availableFormats, '721p'), { code:'FORMAT_UNAVAILABLE' })
    if (id === 'youtube') {
      assert.equal(selectEditingFormat(media.availableFormats, '144p', { partialExtraction: true }).selector, '160+140')
    }
  })
}
test('R2-012 and R2-MP-016–025 exact contracts, future provider and capability limits', () => {
  for (const unsafe of ['best', '001+001', '1/best', 'all[format_id=1]+all[format_id=1]', 'all', 'ba[format_id=1]', '1+2+3']) {
    assert.equal(isExactEditingSelector(unsafe), false)
  }
  const future = parseMediaMetadata(raw([picture(444)]), 'future-fixture', 'https://fixture.invalid/item')
  assert.equal(selectEditingFormat(future.availableFormats, '444p').height, 444)
  const audioOnly = parseMediaMetadata(raw([{ format_id:'audio', ext:'m4a', vcodec:'none', acodec:'aac' }]), 'future-fixture', '')
  assert.deepEqual(audioOnly.availableFormats.editingMp4, [])
  assert.deepEqual(audioOnly.audioOptions, ['mp3'])
  for (const format of [picture(360, { dynamic_range:'HDR10' }), picture(360, { acodec:'none' })]) {
    assert.deepEqual(parseMediaMetadata(raw([format]), 'future-fixture', '').availableFormats.editingMp4, [])
  }
  for (const host of ['archive.org', 'jamendo.com']) assert.equal(detectPlatform('https://' + host + '/offline-r2'), null)
  for (const [width, height] of [[720, 1280], [1280, 720], [888, 444]]) {
    const probe = { format: { format_name:'mov,mp4' }, streams: [
      { index:0, codec_type:'video', codec_name:'h264', profile:'High', width, height, pix_fmt:'yuv420p' },
      { index:1, codec_type:'audio', codec_name:'aac', profile:'LC' }
    ]}
    assert.equal(verifyEditingOutput(probe, height, width), true)
    const args = editingConversionArgs('source.mp4', 'output.mp4', inspectEditingStreams(probe, height, width))
    assert.equal(args[args.indexOf('-c:v')+1], 'copy')
    assert.equal(args[args.indexOf('-c:a')+1], 'copy')
    probe.streams[0].pix_fmt = 'yuv420p10le'
    assert.throws(() => verifyEditingOutput(probe, height, width), { code:'EDITING_PROFILE_UNAVAILABLE' })
  }
})
