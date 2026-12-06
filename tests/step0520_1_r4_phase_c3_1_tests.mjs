import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { appendFile, copyFile, mkdir, realpath, stat, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { Sequelize } from 'sequelize'
import { SequelizeStorage } from 'umzug'
import { initializeModels } from '../src/main/backend/models/index.js'
import { runMigrations } from '../src/main/backend/migrations/index.js'
import * as initial from '../src/main/backend/migrations/001-initial-schema.js'
import * as totals from '../src/main/backend/migrations/002-add-download-progress-totals.js'
import * as prior from '../src/main/backend/migrations/003-add-video-download-mode.js'
import * as current from '../src/main/backend/migrations/004-add-transfer-checkpoint.js'
import { captureTransferCheckpoint, readTransferCheckpoint } from '../src/main/backend/coreModules/liveProgress/transferContinuity.js'

const [session, action, batch = 'initial'] = process.argv.slice(2)
assert.ok(['online', 'offline'].includes(session) && ['seed', 'restore'].includes(action))
assert.ok(/^(initial|matrix\d+|edge\d+|advance\d+)$/.test(batch))
const advancing = batch.startsWith('advance')
const edge = advancing || batch.startsWith('edge')
const fullMatrix = batch.startsWith('matrix')
const root = resolve('dist-store', process.env.APPLAN2_C3_WORKSPACE || 'STEP_0520_1_R4_PHASE_C3_1_DURABLE_RECOVERY_TEST_WORKSPACE')
assert.equal(dirname(root), resolve('dist-store'))
assert.equal(await realpath(root), root)
const fixture = join(root, 'media', 'compatible-avc [job-26].mp4')
const workspace = join(root, batch === 'initial' ? session : batch + '-' + session)
if (action === 'seed') await mkdir(workspace)
assert.equal(await realpath(workspace), workspace)
const storage = join(workspace, 'isolated.sqlite')
if (action === 'restore') assert.equal((await stat(storage)).isFile(), true)
const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false })
const tools = Object.fromEntries(['yt-dlp', 'node', 'ffmpeg', 'ffprobe'].map(tool => [
  tool, resolve('resources/bin/win32-x64', tool + '.exe')
]))
const providers = [
  ['youtube', 'https://www.youtube.com/watch?v=sample00001'],
  ['facebook', 'https://www.facebook.com/watch/?v=101'],
  ['instagram', 'https://www.instagram.com/reel/Sample01/'],
  ['tiktok', 'https://www.tiktok.com/@fixture/video/101'],
  ['twitter', 'https://x.com/fixture/status/101']
]
const runtime = { sequelize, workspace, tools, observed: new Map() }
globalThis.durableC31 = runtime
const stub = {
  '../config/database.js': 'export const getDatabase=()=>globalThis.durableC31.sequelize',
  './downloadPathService.js': 'export const getDefaultDownloadPath=()=>globalThis.durableC31.workspace; export const resolveValidatedDownloadPath=getDefaultDownloadPath',
  './executablePathService.js': `
    const {tools}=globalThis.durableC31;
    export const resolveYtDlpPath=()=>tools['yt-dlp'],resolveJavaScriptRuntimePath=()=>tools.node,
      resolveFFmpegPath=()=>tools.ffmpeg,resolveFFprobePath=()=>tools.ffprobe,
      resolveJavaScriptRuntimeOption=()=>'node',resolveFFmpegLocationDirectory=()=>null`,
  './processInterruptionService.js': 'export const resolveCtrlBreakHelperPath=()=>"process-double"; ' +
    'export async function gracefullyInterruptProcess(entry){entry.childProcess.emit("close",1,"SIGTERM");return {success:true}}; export const terminateProcessTree=null',
  electron: 'export const app={}; export const net={};'
}
const child = 'const r=globalThis.durableC31; export const spawn=(...args)=>r.spawn(...args); ' +
  'export function execFile(){throw Error("Unexpected native process")}; ' +
  "execFile[Symbol.for('nodejs.util.promisify.custom')]=(...args)=>r.probe(...args)"
const hooks = registerHooks({
  resolve(id, ctx, next) {
    const source = id === 'node:child_process' && ctx.parentURL?.endsWith('/downloadService.js') ? child : stub[id]
    return source ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true } : next(id, ctx)
  }
})
let service, recovery, network, analyzer, cleanup, queue
try {
  service = await import('../src/main/backend/services/downloadService.js')
  recovery = await import('../src/main/backend/services/downloadRecoveryService.js')
  network = await import('../src/main/backend/services/networkRecoveryService.js')
  analyzer = await import('../src/main/backend/services/mediaAnalyzerService.js')
  cleanup = await import('../src/main/backend/services/downloadCleanupService.js')
  queue = await import('../src/main/backend/services/downloadQueueService.js')
} finally {
  hooks.deregister()
}
const { default: dns } = await import('node:dns')
const actualLookup = dns.promises.lookup
dns.promises.lookup = async (host) => {
  assert.ok(providers.some(([, link]) => new URL(link).hostname === host))
  return [{ address: '93.184.216.34', family: 4 }]
}
const calls = []
const fixtureShape = (provider) => ({
  combined: edge && ['facebook', 'tiktok'].includes(provider),
  protocol: !edge ? 'https' : { instagram: 'http_dash_segments', tiktok: 'm3u8_native', twitter: 'm3u8' }[provider] ?? 'https'
})
analyzer.setAnalyzerForTesting(async (input) => {
  const provider = providers.find(([, link]) => link === input)?.[0]
  assert.ok(provider)
  calls.push(provider)
  const { combined, protocol } = fixtureShape(provider)
  const formats = [{ format_id: 'v', ext: 'mp4', width: 640, height: 360, protocol, dynamic_range: 'SDR',
    vcodec: 'avc1.640028', acodec: combined ? 'mp4a.40.2' : 'none',
    ...(edge && provider === 'facebook' ? { filesize_approx: 45000 } : { filesize: combined ? 45000 : 30000 }) }]
  if (!combined) formats.push({ format_id: 'a', ext: 'm4a', protocol: 'https',
    vcodec: 'none', acodec: 'mp4a.40.2', filesize: 15000 })
  return analyzer.parseMediaMetadata({ id: 'fixture', title: 'Owned synthetic', duration: 1, formats }, provider, input)
})
let cleanupIntents = 0
cleanup.setCleanupHandlerForTesting(() => {
  cleanupIntents++
  return { success: true }
}) // Retain all owned fixtures.
network.setConnectivityCheckerForTesting(async () => false)

async function interruptAcquisition(jobId, kind, fresh, quiet = false, additions = []) {
  const reached = Promise.withResolvers()
  runtime.interrupt = { kind, fresh, reached, quiet, additions }
  const run = service.executeDownloadJob(jobId).catch(err => {
    reached.reject(runtime.failure ?? err)
    return err
  })
  try {
    await reached.promise
    if (kind === 'pause') assert.equal((await queue.pauseDownloadJob(jobId)).outcome, 'paused')
    if (kind === 'shutdown') await service.shutdownActiveDownloads({ timeoutMs: 1000 })
    const outcome = await run
    if (kind === 'disconnect') assert.equal(outcome.code, 'NETWORK_ERROR')
  } finally {
    network.clearJobRetryState(jobId)
    runtime.interrupt = null
  }
}

async function seed() {
  const context = sequelize.getQueryInterface()
  const history = new SequelizeStorage({ sequelize })
  for (const [name, migration] of [
    ['001-initial-schema', initial], ['002-add-download-progress-totals', totals], ['003-add-video-download-mode', prior]
  ]) {
    await migration.up({ context })
    await history.logMigration({ name })
  }
  await context.bulkInsert('media_items', [{ id: 1, source_url: providers[0][1], title: 'Legacy' }])
  await context.bulkInsert('download_jobs', ['completed', 'paused', 'interrupted', 'queued'].map((status, i) => ({
    id: i + 1, media_id: 1, quality: '360p', output_format: 'mp4', status
  })))
  await context.bulkInsert('app_settings', [{ key: 'c31_fixture', value: 'preserved' }])
  await runMigrations(sequelize)
  await runMigrations(sequelize)
  const { DownloadJob, MediaItem, AppSetting } = initializeModels(sequelize)
  assert.deepEqual((await DownloadJob.findAll({ order: ['id'] })).map(r => [r.status, r.transfer_checkpoint]),
    [['completed', null], ['paused', null], ['interrupted', null], ['queued', null]])
  assert.equal((await AppSetting.findOne({ where: { key: 'c31_fixture' } })).value, 'preserved')
  // Exclude dormant legacy queued jobs from the acquisition fixture.
  await DownloadJob.update({ status: 'paused' }, { where: { id: [3, 4] } })
  let checkpointBytes = 0
  for (const [platform, source_url] of providers) {
    const media = await MediaItem.create({ platform, source_url, title: 'Fixture' })
    for (const mode of ['editing', 'original', 'mp3']) {
      const outputFormat = mode === 'mp3' ? 'mp3' : 'mp4'
      const job = await service.createDownloadJob({ mediaItemId: media.id, outputFormat,
        quality: outputFormat === 'mp4' ? '360p' : null, audioBitrateKbps: outputFormat === 'mp3'
          ? edge ? ({ youtube: 128, facebook: 192, instagram: 320, tiktok: 128, twitter: 320 })[platform] : 192 : null,
        videoDownloadMode: outputFormat === 'mp4' ? mode : null })
      const planned = await service.prepareDownloadJobExecution(job.id)
      if (advancing) {
        const project = async (id) => (await DownloadJob.findByPk(id)).toJSON()
        const resume = async () => assert.equal((await queue.resumeDownloadJob(job.id, {
          isOnline: true, enqueue: () => {}
        })).outcome, 'resumed')
        const total = outputFormat === 'mp3' ? 15000 : 45000
        await interruptAcquisition(job.id, 'pause', true)
        assert.deepEqual((await project(job.id)).retainedTransfer, { bytes: 4000, total, confidence: 'exact' })
        for (const [additions, bytes] of [[[1, 499], 4500], [[501], 5001]]) {
          await resume()
          await interruptAcquisition(job.id, 'pause', false, false, additions)
          assert.deepEqual((await project(job.id)).retainedTransfer, { bytes, total, confidence: 'exact' })
          assert.deepEqual(service.listActiveDownloadProgress(), [])
        }
        await resume()
        await interruptAcquisition(job.id, 'disconnect', false, true)
        const waiting = await project(job.id)
        assert.equal(waiting.status, 'interrupted')
        assert.deepEqual(waiting.retainedTransfer, { bytes: 5001, total, confidence: 'exact' })

        const extra = { media_id: media.id, output_format: outputFormat, quality: job.quality,
          video_download_mode: job.video_download_mode, audio_bitrate_kbps: job.audio_bitrate_kbps,
          status: 'queued' }
        const paused = await DownloadJob.create(extra)
        await interruptAcquisition(paused.id, 'pause', true)
        const unqualified = await DownloadJob.create(extra)
        const before = cleanupIntents
        await interruptAcquisition(unqualified.id, 'unqualified', true)
        const suffix = outputFormat === 'mp3' ? 'm4a' : fixtureShape(platform).combined ? 'mp4' : 'fv.mp4'
        const partial = cleanup.getJobTemporaryWorkspacePath(unqualified.id, workspace)
        for (const label of ['candidate-one', 'candidate-two']) {
          assert.equal((await stat(join(partial, `${label} [job-${unqualified.id}].${suffix}.part`))).size, 4000)
        }
        assert.equal(cleanupIntents, before)
        assert.equal((await project(unqualified.id)).status, 'interrupted')
        assert.equal((await project(unqualified.id)).retainedTransfer, undefined)
        continue
      }
      if (edge) {
        await interruptAcquisition(job.id, 'pause', true)
        const saved = (await DownloadJob.findByPk(job.id)).toJSON().retainedTransfer
        assert.deepEqual(saved, { bytes: 4000, total: outputFormat === 'mp3' ? 15000 : 45000, confidence: 'exact' })
        for (let repeat = 0; repeat < 2; repeat++) {
          const resumed = await queue.resumeDownloadJob(job.id, { isOnline: true, enqueue: () => {} })
          assert.equal(resumed.outcome, 'resumed')
          await interruptAcquisition(job.id, 'pause', false, true)
          assert.deepEqual((await DownloadJob.findByPk(job.id)).toJSON().retainedTransfer, saved)
        }
        const early = await DownloadJob.create({ media_id: media.id, output_format: outputFormat,
          quality: job.quality, video_download_mode: job.video_download_mode,
          audio_bitrate_kbps: job.audio_bitrate_kbps, status: 'queued' })
        const plan = await service.prepareDownloadJobExecution(early.id)
        const claimed = await service.claimQueuedDownloadJob(early.id)
        const checkpoint = captureTransferCheckpoint(claimed, plan, { bytes: 0, total: null })
        assert.ok(checkpoint)
        const written = await service.updateDownloadJobDownloadedBytes(early.id, 0, null, false, true, checkpoint)
        assert.equal(written.downloaded_bytes, 0)
        assert.equal(written.progress, 0)
        const suffix = outputFormat === 'mp3' ? 'm4a' : fixtureShape(platform).combined ? 'mp4' : 'fv.mp4'
        await writeFile(join(plan.tempPath, `held [job-${early.id}].${suffix}.part`), Buffer.alloc(4000), { flag: 'wx' })
        continue
      }
      if (fullMatrix) {
        await interruptAcquisition(job.id, 'pause', true)
        assert.equal((await DownloadJob.findByPk(job.id)).downloaded_bytes, 4000)
        const manuallyQueued = []
        assert.equal((await queue.resumeDownloadJob(job.id, { isOnline: true, enqueue: (id) => manuallyQueued.push(id) })).outcome, 'resumed')
        assert.deepEqual(manuallyQueued, [job.id])
        await interruptAcquisition(job.id, 'disconnect', false)
        assert.equal((await DownloadJob.findByPk(job.id)).status, 'interrupted')
        const requeued = []
        const reconnect = await network.resumeInterruptedNetworkJobs({ isOnline: true, enqueue: (id) => requeued.push(id) })
        assert.deepEqual(reconnect.resumedJobIds, [job.id])
        assert.deepEqual(requeued, [job.id])
        await interruptAcquisition(job.id, 'shutdown', false)
        const checkpoint = await DownloadJob.findByPk(job.id)
        assert.equal(checkpoint.status, 'queued')
        assert.equal(checkpoint.downloaded_bytes, 4000)
        assert.ok(readTransferCheckpoint(checkpoint))
        checkpointBytes = Math.max(checkpointBytes, Buffer.byteLength(checkpoint.transfer_checkpoint))
        const paused = await DownloadJob.create({
          media_id: media.id, output_format: outputFormat, quality: job.quality,
          video_download_mode: job.video_download_mode, audio_bitrate_kbps: job.audio_bitrate_kbps,
          status: 'queued'
        })
        await interruptAcquisition(paused.id, 'pause', true)
        assert.equal((await DownloadJob.findByPk(paused.id)).status, 'paused')
        continue
      }
      const claimed = await service.claimQueuedDownloadJob(job.id)
      assert.ok(claimed)
      const bytes = 4000
      const total = outputFormat === 'mp4' ? 45000 : 15000
      const streamSizes = outputFormat === 'mp3' ? [{ id: 'a', bytes: total, confidence: 'exact' }] : undefined
      const checkpoint = captureTransferCheckpoint(claimed, planned, { bytes, total, streams: streamSizes })
      assert.ok(checkpoint && Buffer.byteLength(checkpoint) <= 2048)
      const actual = await service.updateDownloadJobDownloadedBytes(job.id, bytes, total, false, true, checkpoint)
      assert.equal(actual.transfer_checkpoint, checkpoint)
      assert.equal(actual.downloaded_bytes, bytes)
      assert.equal(Object.hasOwn(actual.toJSON(), 'transfer_checkpoint'), false)
      for (const corrupt of ['{', 'x'.repeat(2049), checkpoint.replace('"v":1', '"v":2'),
        checkpoint.replace('"bytes":4000', '"bytes":-1'), checkpoint.replace('"job":' + job.id, '"job":999')]) {
        assert.equal(readTransferCheckpoint({ ...actual.toJSON(), transfer_checkpoint: corrupt }), null)
      }
      const partial = join(planned.tempPath, `held [job-${job.id}].${outputFormat === 'mp3' ? 'm4a' : 'fv.mp4'}.part`)
      await writeFile(partial, Buffer.alloc(bytes), { flag: 'wx' })
    }
  }
  assert.equal(await DownloadJob.count(), advancing ? 49 : fullMatrix || edge ? 34 : 19)
  if (fullMatrix) console.log(JSON.stringify({ session, providerModes: 15, checkpointBytes }))
  // Exercise the authorized rollback on a separate in-memory schema only.
  const rollback = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
  try {
    await runMigrations(rollback)
    await current.down({ context: rollback.getQueryInterface() })
    const columns = await rollback.getQueryInterface().describeTable('download_jobs')
    assert.equal(columns.transfer_checkpoint, undefined)
    assert.ok(columns.video_download_mode && columns.downloaded_bytes)
  } finally {
    await rollback.close()
  }
}

runtime.spawn = (_helper, args) => {
  const running = new EventEmitter()
  running.stdout = new PassThrough()
  running.stderr = new PassThrough()
  setImmediate(async () => {
    try {
      running.stdout.write('APPLAN2_PID:7\nAPPLAN2_PGID:7\n')
      if (args[1] === tools.ffmpeg) {
        await copyFile(fixture, args.at(-1), 1)
      } else {
        assert.equal(args[1], tools['yt-dlp'])
        const marker = args[args.indexOf('-o') + 1].match(/\[job-(\d+)\]/)
        const jobId = Number(marker[1])
        const audio = args.includes('--extract-audio') || args.includes('-x')
        const provider = providers.find(([, link]) => link === args.at(-1))?.[0]
        const combined = !audio && fixtureShape(provider).combined
        const firstTotal = audio ? 15000 : combined ? 45000 : 30000
        const file = join(args[args.indexOf('-P') + 1], `result ${marker[0]}.${audio ? 'mp3' : 'mp4'}`)
        const getLive = () => service.listActiveDownloadProgress().find((item) => item.id === jobId)
        const progress = (id, size, total, status = 'downloading') => running.stdout.write(
          '[download] 10% APPLAN2_FORMAT:' + JSON.stringify(id) + ' APPLAN2_PROGRESS:' +
          JSON.stringify({ status, filename: file + '.' + id, downloaded_bytes: size, total_bytes: total }) + '\n')
        if (runtime.interrupt) {
          const { fresh, kind, reached, quiet, additions } = runtime.interrupt
          const partialDir = advancing ? cleanup.getJobTemporaryWorkspacePath(jobId, workspace) : args[args.indexOf('-P') + 1]
          if (kind === 'unqualified') {
            const suffix = audio ? 'm4a' : combined ? 'mp4' : 'fv.mp4'
            for (const label of ['candidate-one', 'candidate-two']) {
              await writeFile(join(partialDir, `${label} ${marker[0]}.${suffix}.part`), Buffer.alloc(4000), { flag: 'wx' })
            }
            reached.resolve()
            running.emit('error', Object.assign(Error('Fixture lost connection'), { code: 'ENETUNREACH' }))
            return
          }
          const part = join(partialDir, `held ${marker[0]}.${audio ? 'm4a' : combined ? 'mp4' : 'fv.mp4'}.part`)
          if (fresh) await writeFile(part, Buffer.alloc(4000), { flag: 'wx' })
          let count = (await stat(part)).size
          if (!advancing || fresh) assert.equal(count, 4000)
          for (const added of additions) {
            await appendFile(part, Buffer.alloc(added))
            count += added
            progress(audio ? 'a' : 'v', count)
          }
          if (!quiet && !additions.length) progress(audio ? 'a' : 'v', count, firstTotal)
          reached.resolve()
          if (kind === 'disconnect') running.emit('error', Object.assign(Error('Fixture lost connection'), { code: 'ENETUNREACH' }))
          return
        }
        const before = getLive()
        assert.equal(before.bytes, advancing ? 5001 : 4000)
        assert.equal(before.speed, null)
        if (!audio) assert.equal(before.total, 45000)
        progress(audio ? 'a' : 'v', advancing ? 6000 : 5000, firstTotal)
        await delay(275)
        progress(audio ? 'a' : 'v', advancing ? 7000 : 6000, firstTotal)
        const moving = getLive()
        assert.ok(moving.speed > 0 && moving.eta > 0)
        assert.equal(moving.total, audio ? 15000 : 45000)
        runtime.observed.set(jobId, moving.total)
        if (!audio) progress('v', firstTotal, firstTotal, 'finished')
        if (!combined) progress('a', 15000, 15000, 'finished')
        await copyFile(fixture, file, 1)
        running.stdout.write('APPLAN2_FINAL_FILE:' + file + '\n')
      }
      running.emit('close', 0, null)
    } catch (err) {
      runtime.failure = err
      running.emit('error', err)
    }
  })
  return running
}
runtime.probe = async (_exe, args) => {
  const audio = args.at(-1).endsWith('.mp3')
  return { stdout: JSON.stringify({ format: { format_name: audio ? 'mp3' : 'mov,mp4', duration: '1.0' },
    streams: [{ index: 0, codec_type: 'audio', codec_name: audio ? 'mp3' : 'aac', profile: 'LC' },
      ...(!audio ? [{ index: 1, codec_type: 'video', codec_name: 'h264', profile: 'High',
        width: 640, height: 360, pix_fmt: 'yuv420p' }] : [])] }) }
}

async function restore() {
  await runMigrations(sequelize)
  const { DownloadJob } = initializeModels(sequelize)
  const queued = []
  const enqueue = (id) => queued.push(id)
  const mark = performance.now()
  await recovery.recoverInterruptedDownloadJobs({ isOnline: session === 'online', enqueue })
  const startupMs = performance.now() - mark
  let reconnectMs = null
  assert.equal(calls.length, 0)
  const restored = await DownloadJob.findAll({ where: { status: session === 'online' ? 'queued' : 'interrupted' }, include: 'media' })
  const waiting = advancing ? restored.filter((job) => job.downloaded_bytes > 0) : restored
  assert.equal(waiting.length, 15)
  for (const job of waiting) {
    const view = job.toJSON()
    assert.equal(Object.hasOwn(view, 'transfer_checkpoint'), false)
    const total = view.output_format === 'mp3' ? edge && !advancing ? null : 15000 : 45000
    assert.deepEqual(view.retainedTransfer, { bytes: advancing ? 5001 : 4000, total,
      confidence: total === null ? 'unknown' : edge && !advancing && view.media.platform === 'facebook' ? 'estimated' : 'exact' })
  }
  if (session === 'offline') {
    assert.deepEqual(queued, [])
    const started = performance.now()
    const recovered = await network.resumeInterruptedNetworkJobs({ isOnline: true, enqueue })
    reconnectMs = performance.now() - started
    assert.equal(recovered.resumedCount, 15)
  }
  assert.equal(queued.length, 15)
  if (advancing) {
    const failed = (await DownloadJob.findAll({ where: { status: 'failed' }, include: 'media' }))
      .filter((job) => job.error_message?.includes('Existing partial files were preserved'))
    assert.equal(failed.length, 15)
    assert.equal(cleanupIntents, 0)
    for (const { id, output_format, media } of failed) {
      const path = cleanup.getJobTemporaryWorkspacePath(id, workspace)
      const suffix = output_format === 'mp3' ? 'm4a' : fixtureShape(media.platform).combined ? 'mp4' : 'fv.mp4'
      for (const label of ['candidate-one', 'candidate-two']) {
        assert.equal((await stat(join(path, `${label} [job-${id}].${suffix}.part`))).size, 4000)
      }
    }
  }
  assert.deepEqual(queued, [...new Set(queued)].sort((a, b) => a - b))
  assert.equal((await DownloadJob.findByPk(2)).status, 'paused')
  assert.equal((await DownloadJob.findByPk(1)).status, 'completed')
  if (fullMatrix || edge) {
    const paused = await DownloadJob.findAll({ where: { status: 'paused' } })
    assert.equal(paused.length, 18)
    assert.equal(paused.filter(job => job.toJSON().retainedTransfer?.bytes === 4000).length, 15)
  }
  const finished = Promise.withResolvers()
  const admitted = []
  let running = 0
  let peakAdmissions = 0
  let completed = 0
  queue.setExecutorForTesting(async (id, options) => {
    admitted.push(id)
    peakAdmissions = Math.max(peakAdmissions, ++running)
    try {
      const result = await service.executeDownloadJob(id, options)
      assert.equal(result.job.status, 'completed')
      assert.equal(result.job.transfer_checkpoint, null)
      assert.ok(runtime.observed.has(id))
      if (++completed === queued.length) finished.resolve()
    } catch (err) {
      finished.reject(runtime.failure ?? err)
    } finally {
      running--
    }
  })
  for (const id of queued) queue.enqueueDownloadJob(id)
  await finished.promise
  assert.deepEqual(admitted, queued)
  assert.equal(peakAdmissions, 2)
  console.log(JSON.stringify({ session, providerModes: queued.length, startupMs, reconnectMs, peakAdmissions }))
}

try {
  await (action === 'seed' ? seed() : restore())
  console.log(`C3.1 ${session} ${action} passed`)
} finally {
  dns.promises.lookup = actualLookup
  analyzer.resetAnalyzerForTesting()
  cleanup.resetCleanupHandlerForTesting()
  network.resetNetworkMonitoringForTesting()
  queue.resetQueueForTesting()
  await sequelize.close()
}
