import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { copyFile, mkdtemp, readdir, stat, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { basename, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { Sequelize } from 'sequelize'
import { runMigrations } from '../src/main/backend/migrations/index.js'
import { initializeModels } from '../src/main/backend/models/index.js'
import { selectEditingFormat } from '../src/main/backend/services/videoCompatibility/compatibleFormatSelector.js'
import { createProgressCheckpoint } from '../src/main/backend/coreModules/liveProgress/progressCheckpoint.js'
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
          if (runtime.pauseReady) {
            const file = join(parent, 'synthetic ' + jobMarker + '.f397.mp4.part')
            await writeFile(file, Buffer.alloc(4000), { flag: 'wx' })
            await writeFile(join(parent, 'synthetic ' + jobMarker + '.f397.mp4.ytdl'), '{}', { flag: 'wx' })
            child.stdout.write('[download] 10% APPLAN2_FORMAT:"397" APPLAN2_PROGRESS:' +
              JSON.stringify({ status: 'downloading', filename: file, downloaded_bytes: 4000, total_bytes: 30000 }) + '\n')
            runtime.pauseReady.resolve(file)
            if (runtime.syntheticDisconnect) child.emit('error', Object.assign(Error('fixture offline'), { code: 'ENETUNREACH' }))
            return
          }
          if (runtime.resumeProof) {
            const row = (await invoke(controller.getActiveDownloadProgressController)).data.data.find((entry) => entry.id === runtime.resumeProof.id)
            assert.equal(row.bytes, 4000)
            assert.equal(row.total, 45000)
            assert.equal(row.percent, 8.9)
            assert.equal(row.speed, null)
            assert.equal(row.eta, null)
          }
          if (runtime.diskFull) {
            child.emit('error', Object.assign(Error('Synthetic disk full'), { code: 'ENOSPC' }))
            return
          }
          if (runtime.rangeFailures > 0) {
            runtime.rangeFailures--
            if (runtime.captureRangeChild) {
              runtime.rangeChild = child
              const row = (await invoke(controller.getActiveDownloadProgressController)).data.data
                .find((entry) => entry.id === runtime.rangeJobId)
              runtime.rangeAttempt = row.attempt
            }
            child.stderr.write('ERROR: HTTP Error 416: Requested Range Not Satisfiable\n')
            child.emit('close', 1, null)
            return
          }
          if (runtime.rejectAcquisition) {
            if (runtime.solverWarning) child.stderr.write(runtime.solverWarning)
            child.stderr.write('ERROR: Requested format is not available\n')
            child.emit('close', 1, null)
            return
          }
          const output = join(parent, 'acquired ' + jobMarker + '.mp4')
          await copyFile(av1, output, 1)
          if (runtime.solverWarning) child.stderr.write(runtime.solverWarning)
          const selector = args[args.indexOf('-f') + 1]
          const id = Number(jobMarker.slice(5, -1))
          child.stdout.write('[download] 20% APPLAN2_PROGRESS:{invalid json\r\n')
          const progress = (format, bytes, suffix, status = 'finished', total = bytes) => child.stdout.write('[download] 100% ' +
            'APPLAN2_FORMAT:' + JSON.stringify(format) + ' APPLAN2_PROGRESS:' + JSON.stringify({
              status, filename: output + suffix, downloaded_bytes: bytes, total_bytes: total
            }) + '\n')
          if (selector.includes('+')) {
            if (runtime.checkLiveRate) {
              progress(null, 15, '.video', 'downloading', 30000)
              progress('397', 10000, '.video', 'downloading', 30000)
              assert.equal((await invoke(controller.getActiveDownloadProgressController)).data.data
                .find((row) => row.id === id).total, null)
              progress('140', 15, '.audio', 'downloading', 15000)
              const baseline = (await invoke(controller.getActiveDownloadProgressController)).data.data.find((row) => row.id === id)
              assert.equal(baseline.bytes, 10015)
              assert.equal(baseline.total, 45000)
              assert.equal(baseline.speed, null)
              await new Promise((resolve) => setTimeout(resolve, 300))
              progress('397', 20000, '.video', 'downloading', 30000)
              const advancing = (await invoke(controller.getActiveDownloadProgressController)).data.data.find((row) => row.id === id)
              assert.equal(advancing.attempt, baseline.attempt)
              assert.ok(advancing.sequence > baseline.sequence)
              assert.equal(advancing.bytes, 20015)
              assert.equal(advancing.total, 45000)
              assert.ok(advancing.speed > 0)
              assert.equal(advancing.eta, Math.max(1, Math.round(24985 / advancing.speed)))
            }
            progress('397', 30000, '.video')
            const first = await invoke(controller.getActiveDownloadProgressController)
            const transfer = first.data.data.find((row) => row.id === id)
            assert.equal(transfer.percent, 66.7)
            assert.equal(transfer.finished, false)
            assert.equal(service.getActiveDownloadProcess(id).phase, 'downloading')
            progress('140', 15000, '.audio')
            child.stdout.write('APPLAN2_POSTPROCESS:{"status":"started","postprocessor":"Merger"}\n')
            assert.deepEqual(service.getEditingProcessing({ id, status: 'downloading', output_format: 'mp4',
              video_download_mode: 'editing' }), { stage: 'merging', percent: null })
          } else progress(null, 45000, '')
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
          const live = (await invoke(controller.getActiveDownloadProgressController)).data.data.find((row) => row.id === job.id)
          assert.equal(live.finished, true)
          assert.equal(live.speed, null)
          assert.equal(live.eta, null)
          assert.deepEqual(live.processing, visible.processing)
          assert.doesNotMatch(JSON.stringify(live), /APPLAN2|\.mp4|format_id|executionToken/)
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
  './processInterruptionService.js': 'export function resolveCtrlBreakHelperPath(){return "fixture-helper"}; ' +
    'export async function gracefullyInterruptProcess(entry){entry.childProcess.emit("close",1,"SIGTERM");return {success:true}}; export const terminateProcessTree=null',
  './networkRecoveryService.js': 'export function clearJobRetryState(){}; export function scheduleJobRetry(id){' +
    'const jobs=globalThis.r1CodecFixture.retryJobs;if(!jobs) throw Error("Unexpected timers");jobs.push(id)}; export const checkNetworkConnectivity=null',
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

test('B-ARCH-001 and B-FRAG-001 production builder matches six pre-change captures', () => {
  const fixtures = [
    [{ outputFormat: 'mp4', mp4FormatSelector: '137+140', videoDownloadMode: 'original' },
      'd20a8b15492655145895d23c298f1c6d65b6e19f1fee1c9532dac2d2225859d1'],
    [{ outputFormat: 'mp4', mp4FormatSelector: 'b[format_id=22]', videoDownloadMode: 'editing' },
      'd09a813618d93ba731a9cec66cb964a18f62b1fa53c8f11b41a9c87cf295293d'],
    [{ outputFormat: 'mp4', mp4FormatSelector: '137+140', videoDownloadMode: 'editing' },
      '35500c5177ccd8295aecb781bc7cbc7a43158fb6dbe0eaed4ef5424c672512e9'],
    [{ outputFormat: 'mp3', audioBitrateKbps: 128 }, '0d679bbc7aaadb81756b9321f19a225eb11bcb29704cef692cbd1f934ae1026e'],
    [{ outputFormat: 'mp3', audioBitrateKbps: 192 }, '8d9abf6c135374a3345198c912909c6b0da6809a0ed8d17c7805e773ff7dbaf1'],
    [{ outputFormat: 'mp3', audioBitrateKbps: 320 }, '5b2e79ba343a1813b0f8ef52a68b67ade6e650fd6d88c81e0bd70a4f6f308df6']
  ]
  for (const [options, expected] of fixtures) {
    const args = service.buildYtDlpArgs({
      sourceUrl: 'https://example.invalid/fixture', downloadPath: 'fixture-output', tempPath: 'fixture-work',
      jsRuntimeOption: 'node:fixture-node', ffmpegLocation: 'fixture-tools', jobId: 7, quality: '720p',
      transfer: { fragmentCandidate: true, concurrency: 4 }, ...options
    })
    assert.equal(createHash('sha256').update(JSON.stringify(args)).digest('hex'), expected)
  }
})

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
  await t.test('C-DB controlled SQLite checkpoint pressure comparison', async () => {
    await sequelize.query('CREATE TEMP TABLE checkpoint_fixture (value INTEGER NOT NULL)')
    await sequelize.query('INSERT INTO checkpoint_fixture VALUES (0)')
    const count = 200
    async function measure(coalesced) {
      let writes = 0
      let inFlight = 0
      let maxInFlight = 0
      let release
      let first
      const blocked = new Promise((resolve) => { release = resolve })
      const began = new Promise((resolve) => { first = resolve })
      const write = async ({ progress }) => {
        maxInFlight = Math.max(maxInFlight, ++inFlight)
        if (++writes === 1) {
          first()
          await blocked
        }
        await sequelize.query('UPDATE checkpoint_fixture SET value = ?', { replacements: [progress] })
        inFlight--
      }
      const latest = createProgressCheckpoint(write)
      let ordered = Promise.resolve()
      const schedule = (progress) => {
        if (coalesced) latest.schedule({ progress })
        else ordered = ordered.then(() => write({ progress }))
      }
      schedule(1)
      await began
      for (let i = 2; i <= count; i++) schedule(i)
      const start = performance.now()
      release()
      if (coalesced) assert.equal(await latest.flush(), null)
      else await ordered
      const flushMs = Math.round(performance.now() - start)
      const [[row]] = await sequelize.query('SELECT value FROM checkpoint_fixture')
      assert.equal(row.value, count)
      assert.equal(maxInFlight, 1)
      return { writeCount: writes, flushMs, maxInFlight, finalValue: row.value, pendingDepth: coalesced ? 1 : count - 1 }
    }
    const ordered = await measure(false)
    const coalesced = await measure(true)
    assert.equal(ordered.writeCount, 200)
    assert.equal(coalesced.writeCount, 2)
    console.log(JSON.stringify({ stage: 'sqlite_checkpoint_fixture', events: count, ordered, coalesced }))
  })
  await t.test('C1-DB SQLite persists a checkpoint arriving at worker release', async () => {
    let writes = 0
    const arrival = Promise.withResolvers()
    const checkpoint = createProgressCheckpoint(async ({ progress }) => {
      writes++
      await sequelize.query('UPDATE checkpoint_fixture SET value = ?', { replacements: [progress] })
      if (progress === 201) {
        queueMicrotask(() => queueMicrotask(() => {
          checkpoint.schedule({ progress: 202 })
          arrival.resolve()
        }))
      }
    })
    const start = performance.now()
    checkpoint.schedule({ progress: 201 })
    await arrival.promise
    assert.equal(await checkpoint.flush(), null)
    const flushMs = performance.now() - start
    const [[row]] = await sequelize.query('SELECT value FROM checkpoint_fixture')
    assert.equal(row.value, 202)
    assert.equal(writes, 2)
    console.log(JSON.stringify({ stage: 'sqlite_release_boundary', inputs: 2, writes, finalValue: row.value, flushMs }))
  })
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
  assert.deepEqual(job.transfer.streams.map(({ id, role }) => [id, role]), [['397', 'video'], ['140', 'audio']])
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
  const admittedAt = performance.now()
  runtime.checkLiveRate = true
  let result
  try {
    result = await service.executeDownloadJob(id, { requestAt: admittedAt, queuedAt: admittedAt })
  } finally {
    runtime.checkLiveRate = false
  }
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
  for (const stage of ['request_to_queue', 'queue_wait', 'url_admission', 'media_analysis', 'source_selection',
    'disk_space', 'workspace', 'launch_to_first_observed_bytes', 'observed_byte_activity_span', 'child_acquisition_elapsed']) {
    assert.ok(timings.get(stage) >= 0, stage)
  }
  console.log(JSON.stringify({ stage: 'mock_lifecycle_timings_ms',
    values: Object.fromEntries([...timings].map(([key, ms]) => [key, Math.round(ms * 10) / 10])) }))

  const bad = await create(body)
  runtime.badOutput = true
  await assert.rejects(() => service.executeDownloadJob(bad.data.data.id), { code: 'EDITING_PROFILE_UNAVAILABLE' })
  runtime.badOutput = false
  assert.equal((await DownloadJob.findByPk(bad.data.data.id)).status, 'failed')
  assert.equal(await DownloadFile.count({ where: { download_job_id: bad.data.data.id } }), 0)

  await t.test('C1-DB required durable write failure blocks job completion', async () => {
    const blocked = await create(body)
    assert.equal(blocked.code, 201)
    const id = blocked.data.data.id
    assert.ok(Number.isSafeInteger(id))
    await sequelize.query(`CREATE TEMP TRIGGER c1_reject_checkpoint BEFORE UPDATE OF downloaded_bytes
      ON download_jobs WHEN OLD.id = ${id} AND NEW.downloaded_bytes > 0
      BEGIN SELECT RAISE(ABORT, 'C1 synthetic checkpoint error'); END`)
    await assert.rejects(() => service.executeDownloadJob(id))
    const job = await DownloadJob.findByPk(id)
    assert.equal(job.status, 'failed')
    assert.equal(job.downloaded_bytes, 0)
    assert.equal(await DownloadFile.count({ where: { download_job_id: id } }), 0)
    assert.equal(service.getActiveDownloadProcess(id), null)
  })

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
        assert.equal(result.args.includes('--concurrent-fragments'), false)
        assert.equal(result.transfer.streams[0].id, mode === 'mp3' ? null : id)
        assert.equal(result.transfer.delivery, mode === 'mp3' ? 'unknown' :
          evidence.protocol === 'm3u8_native' ? 'native-hls' : 'unknown')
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

  await t.test('C3 managed manual pause and same-mode resume retain aggregate proof', async () => {
    expectedHostname = 'youtube.com'
    runtime.fixtureWidth = 640
    runtime.fixtureHeight = 360
    analyzer.setAnalyzerForTesting(async () => parsed([picture(), sound()]))
    const job = await service.createDownloadJob(body)
    runtime.pauseReady = Promise.withResolvers()
    const timing = {}
    service.setExecutionHooksForTesting({ onDownloadTiming: (stage, ms) => { timing['fresh_' + stage] = ms } })
    const first = service.executeDownloadJob(job.id).catch((error) => error)
    const partial = await runtime.pauseReady.promise
    try {
      const pauseStarted = performance.now()
      const paused = await queue.pauseDownloadJob(job.id)
      assert.equal(paused.outcome, 'paused')
      await first
      timing.pause_persist_ms = performance.now() - pauseStarted
      const durable = await DownloadJob.findByPk(job.id)
      assert.equal(durable.status, 'paused')
      assert.equal(durable.downloaded_bytes, 4000)
      assert.equal(durable.total_bytes, 45000)
      const displayed = (await invoke(controller.listDownloadJobsController, null, { query: {} })).data.data.find((row) => row.id === job.id)
      assert.ok(Number.isSafeInteger(displayed.retainedTransfer.attempt))
      assert.deepEqual(displayed.retainedTransfer, { bytes: 4000, total: 45000, confidence: 'exact',
        attempt: displayed.retainedTransfer.attempt })
      assert.equal((await stat(partial)).size, 4000)
      const queued = []
      const resumeRequested = performance.now()
      const resumed = await queue.resumeDownloadJob(job.id, { isOnline: true, enqueue: (id) => queued.push(id) })
      timing.resume_request_to_queue_ms = performance.now() - resumeRequested
      assert.equal(resumed.outcome, 'resumed')
      assert.deepEqual(queued, [job.id])
    } finally {
      runtime.pauseReady = null
      service.resetExecutionHooksForTesting()
    }
    runtime.resumeProof = { id: job.id }
    service.setExecutionHooksForTesting({ onDownloadTiming: (stage, ms) => { timing['resumed_' + stage] = ms } })
    try {
      const result = await service.executeDownloadJob(job.id)
      assert.equal(result.job.status, 'completed')
      assert.equal(result.job.video_download_mode, 'editing')
      assert.equal(result.job.downloaded_bytes, 45000)
      assert.ok(timing.fresh_preparation >= 0 && timing.resumed_preparation >= 0)
      console.log(JSON.stringify({ stage: 'c3_manual_resume_timings', timing }))
    } finally {
      runtime.resumeProof = null
      service.resetExecutionHooksForTesting()
    }
  })

  await t.test('C3 native-process double disconnect keeps verified retained data and registers once', async () => {
    expectedHostname = 'youtube.com'
    analyzer.setAnalyzerForTesting(async () => parsed([picture(), sound()]))
    const job = await service.createDownloadJob({ ...body, videoDownloadMode: 'original' })
    runtime.pauseReady = Promise.withResolvers()
    runtime.retryJobs = []
    runtime.syntheticDisconnect = true
    try {
      const running = service.executeDownloadJob(job.id).catch((error) => error)
      const retained = await runtime.pauseReady.promise
      const failure = await running
      assert.equal(failure.code, 'NETWORK_ERROR')
      const durable = await DownloadJob.findByPk(job.id)
      assert.equal(durable.status, 'interrupted')
      assert.equal(durable.downloaded_bytes, 4000)
      assert.equal(durable.total_bytes, 45000)
      assert.equal((await stat(retained)).size, 4000)
      assert.deepEqual(runtime.retryJobs, [job.id])
      assert.equal(service.getActiveDownloadProcess(job.id), null)
      await queue.pauseDownloadJob(job.id)
      assert.equal((await DownloadJob.findByPk(job.id)).status, 'paused')
      const resumed = await queue.resumeDownloadJob(job.id, { isOnline: true, enqueue: () => {} })
      assert.equal(resumed.outcome, 'resumed')
      analyzer.setAnalyzerForTesting(async () => parsed([picture({ format_id: '399' }), sound()]))
      const before = runtime.calls.length
      await assert.rejects(() => service.executeDownloadJob(job.id), { code: 'FORMAT_UNAVAILABLE' })
      assert.equal(runtime.calls.length, before)
      assert.equal((await stat(retained)).size, 4000)
    } finally {
      runtime.pauseReady = null
      runtime.retryJobs = null
      runtime.syntheticDisconnect = false
    }
  })

  await t.test('B-RETRY production range fallback runs once after releasing the previous attempt', async () => {
    expectedHostname = 'youtube.com'
    runtime.fixtureWidth = 640
    runtime.fixtureHeight = 360
    const dispatch = () => runtime.calls.filter((call) => call[1] === tools['yt-dlp'])
    const makeJob = () => service.createDownloadJob(body)
    let preparations = 0
    let changeIdentity = false
    analyzer.setAnalyzerForTesting(async () => parsed([
      picture({ format_id: changeIdentity && preparations++ > 0 ? '399' : '397' }), sound()
    ]))

    runtime.rangeFailures = 1
    const firstCount = dispatch().length
    const first = await makeJob()
    runtime.captureRangeChild = true
    runtime.rangeJobId = first.id
    let retryObserved = false
    service.setExecutionHooksForTesting({
      async beforePrepareWorkspace({ jobId }) {
        if (jobId !== first.id || !runtime.rangeChild) return
        runtime.rangeChild.stdout.write('[download] 75% APPLAN2_FORMAT:"397" ' +
          'APPLAN2_PROGRESS:{"status":"downloading","downloaded_bytes":99999}\n')
        const row = (await invoke(controller.getActiveDownloadProgressController)).data.data
          .find((entry) => entry.id === first.id)
        assert.ok(row.attempt > runtime.rangeAttempt)
        assert.equal(row.bytes, 0)
        assert.equal(row.speed, null)
        assert.equal(row.eta, null)
        retryObserved = true
      }
    })
    let result
    try {
      result = await service.executeDownloadJob(first.id)
    } finally {
      runtime.captureRangeChild = false
      service.resetExecutionHooksForTesting()
    }
    assert.equal(retryObserved, true)
    assert.equal(result.job.status, 'completed')
    assert.equal(result.job.video_download_mode, 'editing')
    const [previousArgs, retryArgs] = dispatch().slice(firstCount)
    assert.deepEqual(retryArgs, previousArgs)
    assert.equal(dispatch().length - firstCount, 2)
    assert.equal(service.getActiveDownloadProcess(first.id), null)

    runtime.rangeFailures = 3
    const secondCount = dispatch().length
    const second = await makeJob()
    await assert.rejects(() => service.executeDownloadJob(second.id), { code: 'YT_DLP_FAILED' })
    assert.equal(dispatch().length - secondCount, 2)
    assert.equal((await DownloadJob.findByPk(second.id)).status, 'failed')
    assert.equal(service.getActiveDownloadProcess(second.id), null)

    changeIdentity = true
    runtime.rangeFailures = 1
    const thirdCount = dispatch().length
    const third = await makeJob()
    await assert.rejects(() => service.executeDownloadJob(third.id), { code: 'FORMAT_UNAVAILABLE' })
    assert.equal(dispatch().length - thirdCount, 1)
    assert.equal((await DownloadJob.findByPk(third.id)).status, 'failed')

    analyzer.setAnalyzerForTesting(async () => {
      throw Object.assign(Error('HTTP 429; timed out reading secondary metadata'), { code: 'YOUTUBE_RATE_LIMITED' })
    })
    const limited = await makeJob()
    const limitedCount = dispatch().length
    await assert.rejects(() => service.executeDownloadJob(limited.id), { code: 'YOUTUBE_RATE_LIMITED' })
    assert.equal(dispatch().length, limitedCount)
    assert.equal((await DownloadJob.findByPk(limited.id)).status, 'failed')
    assert.equal(service.getActiveDownloadProcess(limited.id), null)

    analyzer.setAnalyzerForTesting(async () => parsed([picture(), sound()]))
    runtime.diskFull = true
    const diskFull = await makeJob()
    await assert.rejects(() => service.executeDownloadJob(diskFull.id), { code: 'DISK_FULL' })
    assert.equal((await DownloadJob.findByPk(diskFull.id)).status, 'failed')
    assert.equal(await DownloadFile.count({ where: { download_job_id: diskFull.id } }), 0)
    runtime.diskFull = false

    runtime.rangeFailures = 1
    const stopped = await makeJob()
    const stoppedCount = dispatch().length
    cleanup.setCleanupHandlerForTesting(() => {
      service.getActiveDownloadProcess(stopped.id).shutdownRequested = true
      return { success: true }
    })
    assert.equal(await service.executeDownloadJob(stopped.id), null)
    assert.equal(dispatch().length - stoppedCount, 1)
    assert.equal((await DownloadJob.findByPk(stopped.id)).status, 'queued')
    assert.equal(service.getActiveDownloadProcess(stopped.id), null)
  })
})
