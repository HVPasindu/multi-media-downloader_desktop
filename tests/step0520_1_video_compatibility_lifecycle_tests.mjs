import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { copyFile, mkdtemp, readdir } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { basename, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { Sequelize } from 'sequelize'
import { up as createOldSchema } from '../src/main/backend/migrations/001-initial-schema.js'
import { up as addOldProgress } from '../src/main/backend/migrations/002-add-download-progress-totals.js'
import { runMigrations } from '../src/main/backend/migrations/index.js'
import { initializeModels } from '../src/main/backend/models/index.js'

const root = process.cwd()
const fixtureRoot = resolve(root, 'dist-store', 'STEP_0520_1_CODEC_COMPATIBILITY_TEST_WORKSPACE')
const workspace = await mkdtemp(join(fixtureRoot, 'lifecycle-'))
const sourceFixture = join(fixtureRoot, 'compatible-avc [job-26].mp4')
const ffmpeg = resolve(root, 'resources/bin/win32-x64/ffmpeg.exe')
const ffprobe = resolve(root, 'resources/bin/win32-x64/ffprobe.exe')
const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })

let processing
let spawned
let pendingChild
let blockConversion = false
let failConversion = false
let wrongProfile = false
let failProbe = false
const runtime = {
  database: sequelize,
  workspace,
  ffmpeg,
  ffprobe,
  probe(tool, args) {
    assert.equal(tool, ffprobe)
    if (failProbe) return Promise.reject(Object.assign(Error('fixture probe failed'), { code: 'EACCES' }))
    const file = args.at(-1)
    const codec = wrongProfile && !file.includes('.applan2-partial-downloads') ? 'av1' : 'h264'
    return Promise.resolve({ stdout: JSON.stringify({
      format: { format_name: file.endsWith('.mp3') ? 'mp3' : 'mov,mp4' },
      streams: [
        { index: 0, codec_type: 'video', codec_name: codec, width: 640, height: 360,
          pix_fmt: 'yuv420p', profile: 'High' },
        { index: 1, codec_type: 'audio', codec_name: file.endsWith('.mp3') ? 'mp3' : 'aac',
          profile: 'LC' }
      ]
    }) })
  },
  spawn(_exe, args) {
    assert.equal(args[0], 'spawn')
    assert.equal(args[1], ffmpeg)
    assert.ok(args.includes('-n'))
    assert.match(args.at(-1), /editing-.*\.mp4$/)
    spawned++
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    pendingChild = child
    setImmediate(async () => {
      child.stdout.write('APPLAN2_PID:123\nAPPLAN2_PGID:123\n')
      processing?.()
      if (blockConversion) return
      if (!failConversion) {
        try {
          await copyFile(args[args.indexOf('-i') + 1], args.at(-1), 1)
        } catch (error) {
          child.emit('error', error)
          return
        }
      }
      child.emit('close', failConversion ? 1 : 0, null)
    })
    return child
  }
}
globalThis.step05201Fixture = runtime

const networkGuard = "export async function checkNetworkConnectivity() { throw Error('Unexpected network') }; " +
  'export function scheduleJobRetry() { throw Error("Unexpected retry timer") }; export function clearJobRetryState() {}'
const pathGuard = 'const r=globalThis.step05201Fixture; ' +
  'export async function resolveValidatedDownloadPath() { return r.workspace }; ' +
  'export async function getDefaultDownloadPath() { return r.workspace }'
const toolGuard = 'const r=globalThis.step05201Fixture; ' +
  'export const resolveFFmpegPath = () => r.ffmpeg, resolveFFprobePath = () => r.ffprobe; ' +
  'export function resolveYtDlpPath(){ throw Error("yt-dlp prohibited") }; ' +
  'export function resolveJavaScriptRuntimePath(){ throw Error("Unexpected runtime resolution") }; ' +
  'export function resolveJavaScriptRuntimeOption(){ throw Error("Unexpected runtime resolution") }; ' +
  'export function resolveFFmpegLocationDirectory(){ throw Error("Unexpected network preparation") }'
const processGuard = 'export function resolveCtrlBreakHelperPath(){ return "fixture-only" }; ' +
  'export async function terminateProcessTree(entry){ entry.childProcess.emit("close", 1, "SIGTERM"); return {success:true} }; ' +
  'export const gracefullyInterruptProcess = terminateProcessTree'
const childGuard = 'const r=globalThis.step05201Fixture; export const spawn = (...args) => r.spawn(...args); ' +
  'export function execFile(){ throw Error("Unexpected native execFile") }; ' +
  "execFile[Symbol.for('nodejs.util.promisify.custom')] = (...args) => r.probe(...args)"
const securityGuard =
  'export function validateMediaUrlSyntax(url){ if (!url.startsWith("https://youtube.com/")) throw Error("Bad fixture"); return {sourceUrl:url} }; ' +
  "export async function validateMediaUrl(url){ return validateMediaUrlSyntax(url) }"
const guarded = {
  '../config/database.js': 'export const getDatabase = () => globalThis.step05201Fixture.database',
  './downloadPathService.js': pathGuard,
  './executablePathService.js': toolGuard,
  './processInterruptionService.js': processGuard,
  './networkRecoveryService.js': networkGuard,
  './mediaAnalyzerService.js': 'export function analyzeMedia(){ throw Error("Unexpected extraction") }',
  './mediaUrlSecurityService.js': securityGuard,
  '../services/mediaUrlSecurityService.js': securityGuard,
  '../services/mediaAnalyzerService.js': 'export function analyzeMedia(){ throw Error("Unexpected extraction") }'
}
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const stub = specifier === 'node:child_process' && context.parentURL?.endsWith('/downloadService.js')
      ? childGuard
      : guarded[specifier]
    if (typeof stub === 'string') {
      return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true }
    }
    return next(specifier, context)
  }
})
let service, duplicate, controller, recovery, retry, queue, cleanup
try {
  service = await import('../src/main/backend/services/downloadService.js')
  duplicate = await import('../src/main/backend/services/downloadDuplicateService.js')
  recovery = await import('../src/main/backend/services/downloadRecoveryService.js')
  retry = await import('../src/main/backend/services/downloadRetryService.js')
  queue = await import('../src/main/backend/services/downloadQueueService.js')
  cleanup = await import('../src/main/backend/services/downloadCleanupService.js')
  controller = await import('../src/main/backend/controllers/downloadController.js')
} finally {
  hooks.deregister()
}

const context = sequelize.getQueryInterface()
const stamp = new Date('2026-01-01T00:00:00Z')
const sourceUrl = 'https://youtube.com/watch?v=fixture_123'
const createJob = (videoDownloadMode, outputFormat = 'mp4') => service.createDownloadJob({
  mediaItemId: 1, outputFormat, quality: '360p', audioBitrateKbps: 192, videoDownloadMode
})

async function invoke(handler, body) {
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this },
    json(data) { return { status: this.statusCode, data } } }
  return handler({ body }, response, (error) => { throw error })
}

async function prepareLocalJob() {
  const job = await createJob('editing')
  const staging = await cleanup.prepareJobTemporaryWorkspace(job.id, workspace)
  const file = join(staging, 'synthetic [360p] [job-' + job.id + '].mp4')
  await copyFile(sourceFixture, file, 1)
  await job.update({ downloaded_bytes: 12345, total_bytes: 12345 })
  return { job, file, staging }
}

test('isolated migration, mode-aware contracts, and controlled lifecycle', async (t) => {
  t.after(async () => {
    cleanup.resetCleanupHandlerForTesting()
    delete globalThis.step05201Fixture
    await sequelize.close()
  })
  const cleanups = []
  cleanup.setCleanupHandlerForTesting((id, path) => {
    assert.equal(path, workspace)
    cleanups.push(id)
    return { success: true }
  })

  await t.test('CODEC-055–057 real migration preserves old rows and persists new mode', async () => {
    await createOldSchema({ context })
    await addOldProgress({ context })
    await context.createTable('SequelizeMeta', { name: { type: 'VARCHAR(255)', primaryKey: true } })
    await context.bulkInsert('SequelizeMeta', [
      { name: '001-initial-schema' }, { name: '002-add-download-progress-totals' }
    ])
    await context.bulkInsert('media_items', [
      { id: 1, source_url: sourceUrl, platform: 'youtube', created_at: stamp, updated_at: stamp }
    ])
    await context.bulkInsert('download_jobs', [
      { id: 1, media_id: 1, quality: '360p', output_format: 'mp4', status: 'queued',
        source_type: 'link', progress: 23, downloaded_bytes: 27, created_at: stamp, updated_at: stamp }
    ])
    await runMigrations(sequelize)
    initializeModels(sequelize)
    const old = await sequelize.models.DownloadJob.findByPk(1)
    assert.deepEqual([old.video_download_mode, old.progress, old.source_type], [null, 23, 'link'])
    const editing = await createJob('editing')
    const original = await createJob(undefined)
    const mp3 = await createJob('editing', 'mp3')
    assert.deepEqual(
      (await Promise.all([editing, original, mp3].map((job) => job.reload())))
        .map(({ video_download_mode }) => video_download_mode),
      ['editing', 'original', null]
    )
  })

  await t.test('CODEC-050–061 actual controllers and duplicate paths share the mode', async () => {
    const request = { mediaItemId: 1, outputFormat: 'mp4', quality: '360p' }
    const editing = await invoke(controller.checkDownloadDuplicateController, {
      ...request, videoDownloadMode: 'editing'
    })
    const original = await invoke(controller.checkDownloadDuplicateController, request)
    assert.equal(original.status, 200)
    assert.equal(original.data.data.id, 1)
    assert.notEqual(editing.data.data.id, original.data.data.id)
    for (const mode of ['editing', 'original']) {
      const response = await invoke(controller.createDownloadJobController, {
        ...request, videoDownloadMode: mode
      })
      assert.equal(response.status, 200)
      assert.equal(response.data.data.video_download_mode ?? 'original', mode)
    }
    for (const handler of [controller.createDownloadJobController, controller.checkDownloadDuplicateController]) {
      assert.equal((await invoke(handler, { ...request, videoDownloadMode: null })).status, 400)
    }
    const identity = (mode, outputFormat = 'mp4') => duplicate.buildDownloadRequestIdentity({
      sourceUrl, outputFormat, quality: '360p', audioBitrateKbps: 192, videoDownloadMode: mode
    })
    assert.equal(identity('original'), identity(undefined))
    assert.notEqual(identity('editing'), identity(undefined))
    assert.equal(identity('editing', 'mp3'), identity(undefined, 'mp3'))
    let releases
    let invocations = 0
    const task = () => {
      invocations++
      return new Promise((done) => { releases = () => done({ id: 9 }) })
    }
    const first = duplicate.withDownloadCreationGuard(identity('editing'), task)
    const second = duplicate.withDownloadCreationGuard(identity('editing'), task)
    releases()
    await Promise.all([first, second])
    assert.equal(invocations, 1)
    const plans = { mp4Formats: [{ formatId: 'legacy', quality: '360p', audioIncluded: true }] }
    assert.equal(service.resolveMp4FormatSelector(plans, '360p').selector, 'legacy')
    const args = service.buildYtDlpArgs({
      sourceUrl, outputFormat: 'mp3', audioBitrateKbps: 192, downloadPath: workspace
    })
    assert.deepEqual(args.slice(args.indexOf('-f'), args.indexOf('-f') + 8), [
      '-f', 'ba', '-x', '--audio-format', 'mp3', '--audio-quality', '192K', '--print'
    ])
  })

  await t.test('CODEC-047–049,064,066–068,080 managed finalization and compatibility probes', async () => {
    const { job, file } = await prepareLocalJob()
    spawned = 0
    let start
    const started = new Promise((done) => { start = done })
    processing = start
    await assert.rejects(async () => {
      failProbe = true
      try { await service.verifyFinalMediaContent(file, 'mp4', { videoDownloadMode: 'editing', quality: '360p' }) }
      finally { failProbe = false }
    }, { code: 'FFPROBE_FAILED' })
    wrongProfile = true
    try {
      assert.equal(await service.verifyFinalMediaContent(join(workspace, 'legacy.mp4'), 'mp4'), true)
    } finally { wrongProfile = false }
    assert.equal(await service.verifyFinalMediaContent(join(workspace, 'legacy.mp3'), 'mp3'), true)

    blockConversion = true
    const execution = service.executeDownloadJob(job.id)
    await started
    assert.equal(spawned, 1)
    assert.equal(service.getActiveDownloadProcess(job.id).childProcess, pendingChild)
    const active = await sequelize.models.DownloadJob.findByPk(job.id)
    assert.deepEqual([active.status, active.progress, active.downloaded_bytes], ['downloading', 99, 12345])
    assert.equal(await sequelize.models.DownloadFile.count({ where: { download_job_id: job.id } }), 0)
    assert.equal((await service.pauseRunningDownload(job.id)).reason, 'already_finishing')
    const stageFile = join(runtime.workspace, '.applan2-partial-downloads', 'job-' + job.id)
    const files = await readdir(stageFile)
    assert.equal(files.length, 1)
    // Let the managed process close with a controlled failure for the retry case.
    pendingChild.emit('close', 1, null)
    await assert.rejects(execution, { code: 'FFMPEG_FAILED' })
    blockConversion = false
    processing = undefined
    assert.equal((await job.reload()).status, 'failed')
    assert.equal(cleanups.includes(job.id), false)

    await sequelize.models.DownloadJob.update({ status: 'cancelled' }, {
      where: { id: [1, 2, 3, 4] }
    })
    const retried = await retry.retryDownloadJob(job.id, { enqueue: () => true })
    assert.equal(retried.outcome, 'created')
    assert.equal((await job.reload()).video_download_mode, 'editing')
    const done = await service.executeDownloadJob(job.id)
    assert.deepEqual([done.job.status, done.job.progress, done.job.downloaded_bytes], ['completed', 100, 12345])
    assert.equal(done.file.file_name, basename(file))
    assert.equal(await sequelize.models.DownloadFile.count({ where: { download_job_id: job.id } }), 1)
  })

  await t.test('CODEC-070–071 active conversion interruption uses the existing cancel guard', async () => {
    const { job } = await prepareLocalJob()
    let start
    const started = new Promise((done) => { start = done })
    processing = start
    blockConversion = true
    const execution = service.executeDownloadJob(job.id)
    const rejection = assert.rejects(execution, { name: 'DownloadCancelledError' })
    await started
    assert.equal((await service.pauseRunningDownload(job.id)).reason, 'already_finishing')
    assert.equal((await service.cancelRunningDownload(job.id)).success, true)
    await rejection
    assert.equal(service.getActiveDownloadProcess(job.id), null)
    assert.equal((await job.reload()).status, 'cancelled')
    blockConversion = false
    processing = undefined
  })

  await t.test('CODEC-063,074–076 offline recovery, publication, and wrong profile preservation', async () => {
    const { job, file, staging } = await prepareLocalJob()
    await job.update({ status: 'downloading' })
    await copyFile(sourceFixture, join(staging, 'editing-incomplete.mp4'), 1)
    const enqueued = []
    await recovery.recoverInterruptedDownloadJobs({ isOnline: false, enqueue: (id) => enqueued.push(id) })
    assert.ok(enqueued.includes(job.id))
    assert.equal((await job.reload()).video_download_mode, 'editing')
    assert.equal(job.downloaded_bytes, 12345)
    const destination = join(workspace, basename(file))
    await copyFile(sourceFixture, destination, 1)
    spawned = 0
    const adopted = await service.executeDownloadJob(job.id)
    assert.equal(adopted.job.status, 'completed')
    assert.equal(spawned, 0)

    const mismatch = await prepareLocalJob()
    const mismatchPath = join(workspace, basename(mismatch.file))
    await copyFile(sourceFixture, mismatchPath, 1)
    wrongProfile = true
    try {
      await assert.rejects(() => service.executeDownloadJob(mismatch.job.id), { code: 'EDITING_PROFILE_UNAVAILABLE' })
    } finally { wrongProfile = false }
    assert.equal((await mismatch.job.reload()).status, 'failed')
    assert.ok((await readdir(workspace)).includes(basename(mismatchPath)))
    assert.equal(await sequelize.models.DownloadFile.count({ where: { download_job_id: mismatch.job.id } }), 0)
  })

  await t.test('CODEC-065 queue capacity includes jobs awaiting local finalization', async () => {
    const starts = []
    const finish = new Map()
    queue.setExecutorForTesting((id) => {
      starts.push(id)
      return new Promise((done) => finish.set(id, done))
    })
    const tick = () => new Promise((done) => setImmediate(done))
    for (const id of [101, 102, 103]) assert.equal(queue.enqueueDownloadJob(id), true)
    await tick()
    assert.deepEqual(starts, [101, 102])
    assert.equal(queue.getQueueStatus().maxConcurrency, 2)
    finish.get(101)()
    await tick()
    assert.deepEqual(starts, [101, 102, 103])
    finish.get(102)()
    finish.get(103)()
    await tick()
    queue.resetQueueForTesting()
  })
})
