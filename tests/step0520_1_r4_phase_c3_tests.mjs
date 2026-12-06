import assert from 'node:assert/strict'
import { mkdtemp, stat, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { Sequelize } from 'sequelize'
import { runMigrations } from '../src/main/backend/migrations/index.js'
import { initializeModels } from '../src/main/backend/models/index.js'
import {
  captureTransferCheckpoint, checkRetainedSelection, getRetainedTransfer, reconcileTransferCheckpoint
} from '../src/main/backend/coreModules/liveProgress/transferContinuity.js'
import { createTransferProgress } from '../src/main/backend/coreModules/liveProgress/transferProgress.js'
import { describeTransfer } from '../src/main/backend/coreModules/downloadOptimization/transferPolicy.js'

const root = resolve('dist-store', 'STEP_0520_1_R4_PHASE_C3_DOWNLOAD_CONTINUITY_AND_RECOVERY_TEST_WORKSPACE')
const workspace = await mkdtemp(join(root, 'restart-'))
const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
globalThis.stepC3Fixture = { workspace, sequelize }
const mock = {
  '../config/database.js': 'export const getDatabase=()=>globalThis.stepC3Fixture.sequelize',
  './downloadPathService.js': 'export const resolveValidatedDownloadPath=()=>globalThis.stepC3Fixture.workspace;' +
    'export const getDefaultDownloadPath=resolveValidatedDownloadPath',
  electron: 'export const app={}; export const net={};'
}
const hooks = registerHooks({
  resolve(id, ctx, next) {
    const fixture = mock[id]
    return fixture ? { url: 'data:text/javascript,' + encodeURIComponent(fixture), shortCircuit: true } : next(id, ctx)
  }
})
let startup, network, queue, cleanup
try {
  startup = await import('../src/main/backend/services/downloadRecoveryService.js')
  network = await import('../src/main/backend/services/networkRecoveryService.js')
  queue = await import('../src/main/backend/services/downloadQueueService.js')
  cleanup = await import('../src/main/backend/services/downloadCleanupService.js')
} finally {
  hooks.deregister()
}
test.after(async () => {
  network.resetNetworkMonitoringForTesting()
  queue.resetQueueForTesting()
  cleanup.resetCleanupHandlerForTesting()
  await sequelize.close()
})

test('C3-PERSIST matching selected split plan restores the denominator without counting retained bytes as new speed', () => {
  const job = { id: 999, media_id: 9, status: 'paused', output_format: 'mp4',
    video_download_mode: 'original', quality: '720p', downloaded_bytes: 49452614 }
  const transfer = describeTransfer({ video: { formatId: 'v', fileSize: 608013000, protocol: 'https' },
    audio: { formatId: 'a', fileSize: 38538962, protocol: 'https' } })
  const execution = { transfer, downloadPath: workspace }
  job.transfer_checkpoint = captureTransferCheckpoint(job, execution, { bytes: 49452614, total: 646551962 })
  job.transfer_checkpoint = reconcileTransferCheckpoint(job, workspace, { isResumable: true, reconciledBytes: 49452614 })
  assert.deepEqual(getRetainedTransfer(job), { bytes: 49452614, total: 646551962, confidence: 'exact' })
  assert.equal(getRetainedTransfer({ ...job, status: 'cancelled' }), null)
  assert.equal(getRetainedTransfer({ ...job, downloaded_bytes: 0 }), null)
  assert.equal(checkRetainedSelection(job, execution), 'matching')
  assert.equal(checkRetainedSelection(job, { ...execution, downloadPath: join(workspace, 'elsewhere') }), 'changed')
  assert.equal(checkRetainedSelection(job, { ...execution, transfer: describeTransfer({ outputFormat: 'mp3' }) }), 'changed')
  const altered = describeTransfer({ video: { formatId: 'new', fileSize: 646551962, protocol: 'https' } })
  assert.equal(checkRetainedSelection(job, { ...execution, transfer: altered }), 'changed')
  let clock = 0
  const live = createTransferProgress(job.downloaded_bytes, () => clock)
  live.select(transfer, { matchingRetainedPlan: true })
  assert.equal(live.snapshot().percent, 7.6)
  assert.equal(live.snapshot().speed, null)
  live.consume({ status: 'downloading', downloaded_bytes: 63858278 }, 'v')
  assert.equal(live.snapshot().total, 646551962)
  assert.equal(live.snapshot().speed, null)
  clock = 1000
  live.consume({ status: 'downloading', downloaded_bytes: 64858278 }, 'v')
  assert.equal(live.snapshot().speed, 1000000)
  assert.ok(live.snapshot().eta > 0)
  const unknown = createTransferProgress(job.downloaded_bytes, () => clock)
  unknown.select(transfer)
  unknown.consume({ status: 'downloading', downloaded_bytes: 63858278 }, 'v')
  assert.equal(unknown.snapshot().total, null)
})

test('C3-RECOVERY actual offline startup and reconnect preserve retained media, FIFO and pause intent', async () => {
  await runMigrations(sequelize)
  const { DownloadJob, MediaItem } = initializeModels(sequelize)
  const media = await MediaItem.create({ source_url: 'https://example.invalid/fixture', platform: 'youtube', title: 'Recovery' })
  const create = (fields) => DownloadJob.create({ media_id: media.id, output_format: 'mp4',
    quality: '720p', video_download_mode: 'original', downloaded_bytes: 100, progress: 0, ...fields })
  const active = await create({ status: 'downloading' })
  const paused = await create({ status: 'paused' })
  const waiting = await create({ status: 'queued' })
  const unresolved = await create({ status: 'queued', downloaded_bytes: 0 })
  const partial = (job) => join(workspace, `synthetic [job-${job.id}].mp4.part`)
  for (const job of [active, paused, waiting, unresolved]) {
    await writeFile(partial(job), Buffer.alloc(100), { flag: 'wx' })
    await writeFile(join(workspace, `synthetic [job-${job.id}].mp4.ytdl`), '{}', { flag: 'wx' })
  }
  let cleanupCalls = 0
  cleanup.setCleanupHandlerForTesting(() => { cleanupCalls++; return { success: true } })
  const queued = []
  const enqueue = (id) => queued.push(id)
  const offlineStart = performance.now()
  await startup.recoverInterruptedDownloadJobs({ isOnline: false, enqueue })
  const offlineMs = performance.now() - offlineStart
  assert.deepEqual(queued, [])
  assert.equal(cleanupCalls, 0)
  for (const job of [active, waiting]) {
    await job.reload()
    assert.equal(job.status, 'interrupted')
    assert.equal(job.downloaded_bytes, 100)
  }
  assert.equal((await paused.reload()).status, 'paused')
  assert.equal((await unresolved.reload()).downloaded_bytes, 0)
  assert.equal((await stat(partial(unresolved))).size, 100)
  // Keep the unverified fixture out of the online run, so no test cleans it.
  await unresolved.update({ status: 'paused' })
  const offline = await network.resumeInterruptedNetworkJobs({ isOnline: false, enqueue })
  assert.equal(offline.resumedCount, 0)
  const reconnectStart = performance.now()
  const reconnected = await network.resumeInterruptedNetworkJobs({ isOnline: true, enqueue })
  const reconnectMs = performance.now() - reconnectStart
  assert.deepEqual(reconnected.resumedJobIds, [active.id, waiting.id])
  assert.deepEqual(queued, [active.id, waiting.id])
  assert.equal((await active.reload()).downloaded_bytes, 100)
  assert.equal((await paused.reload()).status, 'paused')
  assert.equal((await network.resumeInterruptedNetworkJobs({ isOnline: true, enqueue })).resumedCount, 0)
  assert.equal(cleanupCalls, 0)
  assert.equal((await stat(partial(active))).size, 100)

  // Simulate reading the same database at a later, online application startup.
  startup.resetRecoveryTrackingForTesting()
  await startup.recoverInterruptedDownloadJobs({ isOnline: true, enqueue })
  assert.deepEqual(queued, [active.id, waiting.id, active.id, waiting.id])
  assert.equal((await waiting.reload()).downloaded_bytes, 100)
  assert.equal((await paused.reload()).status, 'paused')
  assert.equal(getRetainedTransfer(paused), null)
  console.log(JSON.stringify({ stage: 'isolated_recovery', offlineMs, reconnectMs, cleanupCalls }))
})
