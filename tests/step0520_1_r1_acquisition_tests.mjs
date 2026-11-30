import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { copyFile, mkdtemp, readdir, stat } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { basename, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { Sequelize } from 'sequelize'
import { runMigrations } from '../src/main/backend/migrations/index.js'
import { initializeModels } from '../src/main/backend/models/index.js'
import { selectEditingFormat } from '../src/main/backend/services/videoCompatibility/compatibleFormatSelector.js'
import { normalizeDownloadJob } from '../src/renderer/src/utils/downloadPresentation.js'
import { getFriendlyErrorInfo } from '../src/renderer/src/utils/errorPresentation.js'
import {
  getMp4ModeAvailability, getMp4ModeSize, resolveModeQuality
} from '../src/renderer/src/features/videoCompatibility/mp4ModeAvailability.js'

const root = process.cwd()
const artifactRoot = resolve(root, 'dist-store', 'STEP_0520_1_R1_CODEC_TEST_WORKSPACE')
const workspace = await mkdtemp(join(artifactRoot, 'acquisition-'))
const compatible = join(artifactRoot, 'compatible-avc [job-26].mp4')
const av1 = join(artifactRoot, 'av1-aac-stage', 'av1-aac [job-27].mp4')
const sourceUrl = 'https://youtube.com/watch?v=fixture_r1A'
const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
const tools = Object.fromEntries(['node', 'yt-dlp', 'ffmpeg', 'ffprobe']
  .map((tool) => [tool, resolve(root, 'resources/bin/win32-x64', tool + '.exe')]))
const runtime = {
  sequelize, workspace, tools, missing: null, calls: [], rejectAcquisition: false, badOutput: false,
  probes: [],
  fixtureWidth: 640,
  fixtureHeight: 360,
  spawn(helper, args) {
    assert.equal(helper, 'fixture-helper')
    assert.equal(args[0], 'spawn')
    runtime.calls.push(args)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    setImmediate(async () => {
      child.stdout.write('APPLAN2_PID:7\nAPPLAN2_PGID:7\n')
      try {
        if (args[1] === tools['yt-dlp']) {
          const parent = args[args.indexOf('-P') + 1]
          const jobMarker = args[args.indexOf('-o') + 1].match(/\[job-\d+\]/)[0]
          if (runtime.rejectAcquisition) {
            if (runtime.solverWarning) child.stderr.write(runtime.solverWarning)
            child.stderr.write('ERROR: Requested format is not available\n')
            child.emit('close', 1, null)
            return
          }
          const output = join(parent, 'acquired ' + jobMarker + '.mp4')
          await copyFile(av1, output, 1)
          if (runtime.solverWarning) child.stderr.write(runtime.solverWarning)
          child.stdout.write('[download] 100% APPLAN2_PROGRESS:' + JSON.stringify({
            status: 'finished', filename: output, downloaded_bytes: 45000, total_bytes: 45000
          }) + '\n')
          if (args[args.indexOf('-f') + 1].includes('+')) {
            child.stdout.write('APPLAN2_POSTPROCESS:{"status":"started","postprocessor":"Merger"}\n')
            const id = Number(jobMarker.slice(5, -1))
            assert.deepEqual(service.getEditingProcessing({ id, status: 'downloading', output_format: 'mp4',
              video_download_mode: 'editing' }), { stage: 'merging', percent: null })
          }
          child.stdout.write('APPLAN2_FINAL_FILE:' + output + '\n')
        } else {
          assert.equal(args[1], tools.ffmpeg)
          assert.equal(args[args.indexOf('-c:v') + 1], 'libx264')
          assert.equal(args[args.indexOf('-c:a') + 1], 'copy')
          await copyFile(compatible, args.at(-1), 1)
          const job = await sequelize.models.DownloadJob.findOne({ where: { status: 'downloading' } })
          assert.ok(args.includes('-progress'))
          child.stdout.write('out_time_')
          child.stdout.write('us=650000\r\nprogress=continue\r\n')
          assert.deepEqual(service.getEditingProcessing(job), { stage: 'converting_video', percent: 65 })
          const polling = await invoke(controller.listDownloadJobsController, null, { query: {} })
          const visible = polling.data.data.find((entry) => entry.id === job.id)
          assert.deepEqual(visible.processing, { stage: 'converting_video', percent: 65 })
          assert.equal(visible.downloaded_bytes, 45000)
          assert.equal(job.progress, 99)
          assert.equal(job.downloaded_bytes, 45000)
          assert.equal(await sequelize.models.DownloadFile.count({ where: { download_job_id: job.id } }), 0)
        }
        child.emit('close', 0, null)
      } catch (error) {
        runtime.doubleError = error
        child.emit('error', error)
      }
    })
    return child
  },
  async probe(exe, args) {
    assert.equal(exe, tools.ffprobe)
    runtime.probes.push(basename(args.at(-1)))
    assert.ok((await stat(args.at(-1))).size > 0)
    const converted = !basename(args.at(-1)).startsWith('acquired ') ||
      !args.at(-1).includes('.applan2-partial-downloads')
    return { stdout: JSON.stringify({
      format: { format_name: 'mov,mp4', duration: '1.0' },
      streams: [
        { index: 0, codec_type: 'video', codec_name: converted && !runtime.badOutput ? 'h264' : 'av1',
          profile: 'High', width: runtime.fixtureWidth, height: runtime.fixtureHeight, pix_fmt: 'yuv420p' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', profile: 'LC' }
      ]
    }) }
  }
}
globalThis.r1CodecFixture = runtime

const toolGuard = 'const f=globalThis.r1CodecFixture; const get=(k)=>f.missing===k ? null : f.tools[k]; ' +
  'export const resolveYtDlpPath=()=>get("yt-dlp"), resolveJavaScriptRuntimePath=()=>get("node"), ' +
  'resolveFFmpegPath=()=>get("ffmpeg"), resolveFFprobePath=()=>get("ffprobe"), ' +
  'resolveJavaScriptRuntimeOption=()=>"node", resolveFFmpegLocationDirectory=()=>null'
const childGuard = 'const f=globalThis.r1CodecFixture; export const spawn=(...a)=>f.spawn(...a); ' +
  'export function execFile(){ throw Error("Unexpected actual execFile") }; ' +
  "execFile[Symbol.for('nodejs.util.promisify.custom')]=(...a)=>f.probe(...a)"
const guard = {
  '../config/database.js': 'export const getDatabase=()=>globalThis.r1CodecFixture.sequelize',
  './executablePathService.js': toolGuard,
  './downloadPathService.js': 'export async function getDefaultDownloadPath(){return globalThis.r1CodecFixture.workspace}; export const resolveValidatedDownloadPath=getDefaultDownloadPath',
  './processInterruptionService.js': 'export function resolveCtrlBreakHelperPath(){return "fixture-helper"}; export const gracefullyInterruptProcess=null, terminateProcessTree=null',
  './networkRecoveryService.js': 'export function clearJobRetryState(){}; export function scheduleJobRetry(){throw Error("Unexpected timers")}; export const checkNetworkConnectivity=null',
  electron: 'export const app={}'
}
const hooks = registerHooks({
  resolve(id, context, next) {
    const stub = id === 'node:child_process' && context.parentURL?.endsWith('/downloadService.js')
      ? childGuard
      : guard[id]
    return typeof stub === 'string'
      ? { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true }
      : next(id, context)
  }
})
let analyzer, service, security, controller, queue, cleanup, duplicate
try {
  analyzer = await import('../src/main/backend/services/mediaAnalyzerService.js')
  service = await import('../src/main/backend/services/downloadService.js')
  security = await import('../src/main/backend/services/mediaUrlSecurityService.js')
  controller = await import('../src/main/backend/controllers/downloadController.js')
  cleanup = await import('../src/main/backend/services/downloadCleanupService.js')
  queue = await import('../src/main/backend/services/downloadQueueService.js')
  duplicate = await import('../src/main/backend/services/downloadDuplicateService.js')
} finally { hooks.deregister() }

const raw = (formats) => ({ id: 'fixture_r1A', title: 'Controlled acquisition', duration: 1, formats })
const parsed = (formats) => analyzer.parseMediaMetadata(raw(formats), 'youtube', sourceUrl)
const picture = (overrides = {}) => ({
  format_id: '397', ext: 'mp4', width: 640, height: 360, vcodec: 'av01.0.01M.08',
  acodec: 'none', dynamic_range: 'unknown', filesize: 30000, ...overrides
})
const sound = (overrides = {}) => ({
  format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', filesize: 15000, ...overrides
})
const combined = (overrides = {}) => picture({
  format_id: '22', width: 1280, height: 720, vcodec: 'avc1.64001f',
  acodec: 'mp4a.40.2', dynamic_range: 'SDR', filesize: 90000, ...overrides
})
const choose = (analysis, quality) => selectEditingFormat(analysis.availableFormats, quality)

test('R1-001–009 raw analysis supports exact known and provisional plans', () => {
  const analysis = parsed([picture(), sound(), combined()])
  assert.deepEqual(analysis.availableFormats.mp4Qualities, ['720p', '360p'])
  assert.deepEqual(analysis.availableFormats.editingMp4, [
    { quality: '720p', status: 'eligible', sourceBytes: 90000, sourceBytesIsEstimate: false },
    { quality: '360p', status: 'provisional', sourceBytes: 45000, sourceBytesIsEstimate: false }
  ])
  assert.equal(choose(analysis, '720p').selector, 'b[format_id=22]')
  assert.equal(choose(analysis, '720p').convertVideo, false)
  assert.equal(choose(analysis, '360p').selector, 'bv[format_id=397]+ba[format_id=140]')
  assert.equal(choose(analysis, '360p').convertVideo, true)

  const missingAudio = parsed([picture(), sound({ acodec: undefined })])
  assert.equal(choose(missingAudio, '360p').selector, 'bv[format_id=397]+all[format_id=140]')
  assert.equal(choose(missingAudio, '360p').convertAudio, true)
  assert.equal(choose(missingAudio, '360p').provisional, true)
  const missingVideo = parsed([combined({ vcodec: undefined })])
  assert.equal(choose(missingVideo, '720p').selector, 'all[format_id=22]')
  assert.equal(choose(missingVideo, '720p').provisional, true)
  const inferredAudio = parsed([combined({ acodec: undefined, audio_ext: 'm4a' })])
  assert.equal(choose(inferredAudio, '720p').provisional, true)
  assert.equal(choose(inferredAudio, '720p').convertAudio, true)

  for (const formats of [
    [combined(), combined({ vcodec: 'hevc' })], [combined({ dynamic_range: 'HDR10' })],
    [combined({ vcodec: 'invented' })], [combined({ acodec: 'none' })],
    [combined({ acodec: undefined })], [combined({ ext: 'webm' })], [combined({ has_drm: true })],
    [combined({ format_id: '22+140' })]
  ]) {
    const result = parsed(formats)
    assert.deepEqual(result.availableFormats.editingMp4, [])
    assert.throws(() => choose(result, '720p'), { code: 'FORMAT_UNAVAILABLE' })
  }
})

for (const [index, height] of [144, 240, 360, 480, 720, 1080].entries()) {
  test('R1-' + (10 + index).toString().padStart(3, '0') + ' exact ' + height + 'p', () => {
    const quality = height + 'p'
    const analysis = parsed([picture({ height, width: 2 * height }), sound()])
    const plan = choose(analysis, quality)
    assert.equal(plan.height, height)
    assert.equal(plan.width, 2 * height)
    assert.deepEqual(getMp4ModeAvailability(analysis, 'editing').qualities, [quality])
    assert.throws(() => choose(analysis, (height + 2) + 'p'), { code: 'FORMAT_UNAVAILABLE' })
  })
}

test('R1-016–019 public capability payload gates Best and explicit choices', () => {
  const analysis = parsed([picture(), sound(), combined({ dynamic_range: 'HDR10' })])
  const publicAnalysis = JSON.parse(JSON.stringify(analysis))
  const editing = getMp4ModeAvailability(publicAnalysis, 'editing')
  const original = getMp4ModeAvailability(publicAnalysis, 'original')
  assert.deepEqual(editing.qualities, ['360p'])
  assert.deepEqual(original.qualities, ['720p', '360p'])
  assert.equal(resolveModeQuality('best', editing.qualities), '360p')
  assert.equal(resolveModeQuality('best', original.qualities), '720p')
  assert.equal(resolveModeQuality('720p', editing.qualities), null)
  assert.equal(resolveModeQuality('360p', editing.qualities), '360p')
  assert.equal(getMp4ModeSize(publicAnalysis, 'editing', 'best', editing), 'Transfer 43.9 KB')
  assert.equal(getMp4ModeAvailability({}, 'editing').known, false)
  for (const quality of editing.qualities) assert.equal(choose(analysis, quality).height, 360)
})

async function invoke(handler, body, request = {}) {
  const res = { status(code) { this.code = code; return this }, json(data) { return { code: this.code, data } } }
  return handler({ body, ...request }, res, (error) => { throw error })
}

test('R1-020–031,036 actual controller, production preparation, and process-mocked dispatch', async (t) => {
  // Guard URL security's real DNS boundary. Only the offline fixture host can be requested.
  const { default: dns } = await import('node:dns')
  let expectedHostname = 'youtube.com'
  t.mock.method(dns.promises, 'lookup', async (hostname) => {
    assert.equal(hostname, expectedHostname)
    return [{ address: '93.184.216.34', family: 4 }]
  })
  t.after(async () => {
    service.resetExecutionHooksForTesting()
    analyzer.resetAnalyzerForTesting()
    cleanup.resetCleanupHandlerForTesting()
    queue.resetQueueForTesting()
    delete globalThis.r1CodecFixture
    await sequelize.close()
  })
  cleanup.setCleanupHandlerForTesting(() => ({ success: true }))
  await runMigrations(sequelize)
  const { MediaItem, DownloadJob, DownloadFile } = initializeModels(sequelize)
  await MediaItem.create({ source_url: sourceUrl, platform: 'youtube', title: 'Controlled fixture' })
  queue.setExecutorForTesting(async () => {})
  analyzer.setAnalyzerForTesting(async (url, options) => {
    assert.equal(url, sourceUrl)
    const result = parsed([picture(), sound(), combined({ dynamic_range: 'HDR10' })])
    if (runtime.solverWarning) {
      if (options.refreshPartial) {
        assert.deepEqual(options.toolchain, { executablePath: tools['yt-dlp'], jsRuntimeOption: 'node:' + tools.node })
      }
      result.extractionStatus = { partial: true, code: 'PROVIDER_JAVASCRIPT_FAILED' }
    }
    return result
  })
  const body = { mediaItemId: 1, outputFormat: 'mp4', quality: '360p', videoDownloadMode: 'editing' }
  const create = (data) => invoke(controller.createDownloadJobController, data)
  const unavailable = await create({ ...body, quality: '720p' })
  assert.equal(unavailable.code, 400)
  assert.equal(unavailable.data.code, 'FORMAT_UNAVAILABLE')
  const accepted = await create(body)
  assert.equal(accepted.code, 201)
  const id = accepted.data.data.id
  assert.equal((await DownloadJob.findByPk(id)).video_download_mode, 'editing')
  assert.equal((await create(body)).data.duplicate, true)
  const identity = (mode) => duplicate.buildDownloadRequestIdentity({ ...body, sourceUrl, videoDownloadMode: mode })
  assert.notEqual(identity('editing'), identity('original'))

  for (const [tool, code] of [
    ['node', 'JAVASCRIPT_RUNTIME_NOT_FOUND'], ['yt-dlp', 'YT_DLP_NOT_FOUND'],
    ['ffmpeg', 'FFMPEG_NOT_FOUND'], ['ffprobe', 'FFPROBE_NOT_FOUND']
  ]) {
    runtime.missing = tool
    await assert.rejects(() => service.prepareDownloadJobExecution(id), { code })
    assert.notEqual(getFriendlyErrorInfo(code).title, 'Quality Unavailable')
  }
  runtime.missing = null
  assert.equal(runtime.calls.length, 0)

  const job = await service.prepareDownloadJobExecution(id)
  assert.equal(job.args[job.args.indexOf('-f') + 1], 'bv[format_id=397]+ba[format_id=140]')
  assert.equal(job.args[job.args.indexOf('--js-runtimes') + 1], 'node:' + tools.node)
  assert.equal(job.args.at(-1), sourceUrl)
  assert.notEqual(job.tempPath, workspace)
  assert.equal(job.args[job.args.indexOf('-P') + 1], job.tempPath)
  assert.equal((await readdir(job.tempPath)).length, 0)
  for (const mp4FormatSelector of [undefined, 'best', 'b[format_id=22]/best']) {
    assert.throws(() => service.buildYtDlpArgs({
      sourceUrl, outputFormat: 'mp4', quality: '360p', downloadPath: workspace,
      videoDownloadMode: 'editing', mp4FormatSelector
    }), { code: 'EDITING_PLAN_INVALID' })
  }

  const timings = new Map()
  service.setExecutionHooksForTesting({ onEditingTiming: (stage, elapsed) => timings.set(stage, elapsed) })
  const result = await service.executeDownloadJob(id)
  service.resetExecutionHooksForTesting()
  assert.equal(runtime.doubleError, undefined)
  assert.deepEqual(runtime.calls.map((call) => call[1]), [tools['yt-dlp'], tools.ffmpeg])
  assert.deepEqual(runtime.calls[0].slice(2), job.args)
  assert.equal(result.job.status, 'completed')
  assert.equal(result.job.video_download_mode, 'editing')
  assert.equal(result.job.downloaded_bytes, 45000)
  assert.equal(result.job.progress, 100)
  assert.equal((await stat(result.file.file_path)).size, (await stat(compatible)).size)
  assert.equal(runtime.probes.length, 2)
  assert.equal(service.getEditingProcessing({ id, status: 'downloading', output_format: 'mp4', video_download_mode: 'editing' }), null)
  for (const stage of ['acquisition', 'merge', 'progress_flush', 'discovery', 'source_probe', 'disk_preflight',
    'converting_video', 'output_probe', 'publication', 'output_file_safety', 'final_verification',
    'completion_lock_wait', 'completion_transaction', 'cleanup']) {
    assert.ok(timings.get(stage) >= 0, stage)
  }

  const bad = await create(body)
  runtime.badOutput = true
  await assert.rejects(() => service.executeDownloadJob(bad.data.data.id), { code: 'EDITING_PROFILE_UNAVAILABLE' })
  runtime.badOutput = false
  assert.equal((await DownloadJob.findByPk(bad.data.data.id)).status, 'failed')
  assert.equal(await DownloadFile.count({ where: { download_job_id: bad.data.data.id } }), 0)

  const refused = await create(body)
  runtime.rejectAcquisition = true
  await assert.rejects(() => service.executeDownloadJob(refused.data.data.id), { code: 'EDITING_SOURCE_UNAVAILABLE' })
  assert.equal((await DownloadJob.findByPk(refused.data.data.id)).downloaded_bytes, 0)

  const original = await service.createDownloadJob({ ...body, videoDownloadMode: 'original' })
  const originalPrepared = await service.prepareDownloadJobExecution(original.id)
  assert.equal(originalPrepared.args[originalPrepared.args.indexOf('-f') + 1], '397+140')
  for (const bitrate of [128, 192, 320]) {
    const args = service.buildYtDlpArgs({ sourceUrl, outputFormat: 'mp3',
      audioBitrateKbps: bitrate, downloadPath: workspace })
    assert.equal(args[args.indexOf('--audio-quality') + 1], bitrate + 'K')
  }
  const message = normalizeDownloadJob({ id, status: 'failed', output_format: 'mp4',
    error_message: '[JAVASCRIPT_RUNTIME_NOT_FOUND] Missing bundled runtime' }).statusText
  assert.match(message, /Runtime/)
  assert.doesNotMatch(message, /quality/i)

  await t.test('R2-002–003,008–011,018,027,029 degraded acquisition dispatch preserves exact source and mode', async () => {
    runtime.solverWarning = '[youtube] n challenge solving failed: Some formats may be missing. private-placeholder\n'
    runtime.rejectAcquisition = false
    const job = await create(body)
    assert.equal(job.code, 201)
    const prepared = await service.prepareDownloadJobExecution(job.data.data.id)
    assert.equal(prepared.args[prepared.args.indexOf('-f') + 1], '397+140')
    const completed = await service.executeDownloadJob(job.data.data.id)
    assert.equal(completed.job.video_download_mode, 'editing')
    assert.equal(completed.job.downloaded_bytes, 45000)
    assert.equal(completed.job.status, 'completed')

    const refused = await create(body)
    runtime.rejectAcquisition = true
    await assert.rejects(() => service.executeDownloadJob(refused.data.data.id), {
      code: 'MEDIA_ENGINE_PARTIAL_FORMATS'
    })
    const record = await DownloadJob.findByPk(refused.data.data.id)
    assert.equal(record.status, 'failed')
    assert.equal(record.downloaded_bytes, 0)
    assert.doesNotMatch(record.error_message, /private-placeholder|addOnDisposeCallback/)
    assert.equal(await DownloadFile.count({ where: { download_job_id: record.id } }), 0)
  })

  await t.test('R2-MP-001–015 production preparation shares mode contracts across enabled providers', async () => {
    runtime.rejectAcquisition = false
    runtime.solverWarning = null
    for (const [host, platform, width, height, id, evidence, bytes, estimated] of [
      ['youtube.com', 'youtube', 1280, 720, '22', { filesize: 90000 }, 90000, false],
      ['facebook.com', 'facebook', 854, 480, 'sd', { filesize: undefined, tbr: 640 }, 80000, true],
      ['instagram.com', 'instagram', 606, 1078, 'dash_1', { filesize: undefined, vbr: 800, abr: 128 }, 116000, true],
      ['tiktok.com', 'tiktok', 540, 960, 'h264_540p', { filesize: undefined, filesize_approx: 91500 }, 91500, true],
      ['x.com', 'twitter', 960, 540, 'hls-1100', { filesize: undefined, protocol: 'm3u8_native', tbr: 1100 }, 137500, true]
    ]) {
      expectedHostname = host
      const url = 'https://' + host + '/offline-r2-preparation'
      const quality = height + 'p'
      const item = await MediaItem.create({ source_url: url, platform, title: 'Offline fixture' })
      analyzer.setAnalyzerForTesting(async (requestUrl) => {
        assert.equal(requestUrl, url)
        return analyzer.parseMediaMetadata(raw([combined({ width, height, format_id: id, ...evidence })]), platform, url)
      })
      for (const mode of ['editing', 'original', 'mp3']) {
        const job = await service.createDownloadJob({
          mediaItemId: item.id,
          outputFormat: mode === 'mp3' ? 'mp3' : 'mp4',
          videoDownloadMode: mode === 'mp3' ? undefined : mode,
          quality,
          audioBitrateKbps: 192
        })
        const result = await service.prepareDownloadJobExecution(job.id)
        const selector = result.args[result.args.indexOf('-f') + 1]
        assert.equal(result.args.at(-1), url)
        assert.equal(selector, mode === 'editing' ? 'b[format_id=' + id + ']' : mode === 'original' ? id : 'ba')
        if (mode === 'editing') {
          assert.deepEqual([result.editingPlan.width, result.editingPlan.height], [width, height])
          assert.deepEqual([result.editingPlan.sourceBytes, result.editingPlan.sourceBytesIsEstimate], [bytes, estimated])
          runtime.fixtureWidth = width
          runtime.fixtureHeight = height
          const completed = await service.executeDownloadJob(job.id)
          assert.equal(completed.job.status, 'completed')
          assert.equal(completed.job.video_download_mode, 'editing')
          assert.equal(completed.job.downloaded_bytes, 45000)
        }
      }
    }
  })
})
