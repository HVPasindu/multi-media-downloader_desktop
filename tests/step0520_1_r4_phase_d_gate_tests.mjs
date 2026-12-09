import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import { copyFile, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createManagedEnv } from './step0520_1_r4_phase_c3_2_tests.mjs'
import { verifyJobPartialDownload } from '../src/main/backend/services/downloadCleanupService.js'

const scopeName = process.env.APPLAN2_C3_WORKSPACE || 'STEP_0520_1_R4_PHASE_D_FAST_FINALIZING_TEST_WORKSPACE'
assert.match(scopeName, /^STEP_0520_1_R4_PHASE_D1?_[A-Z_]+_TEST_WORKSPACE$/)
const scope = resolve('dist-store', scopeName)
assert.equal(await realpath(scope), scope)
const exec = promisify(execFile)
const lookup = dns.promises.lookup
dns.promises.lookup = async () => [{ address: '93.184.216.34', family: 4 }]

async function withFixture(workspace, action) {
  let inspect
  const env = await createManagedEnv(workspace, {
    verifyPartial: (...args) => inspect ? inspect(...args) : verifyJobPartialDownload(...args)
  })
  const { DownloadJob, MediaItem } = env.models
  const argsByAttempt = []
  const cleanup = []
  let nextLaunch
  let findConversion
  env.cleanup.setCleanupHandlerForTesting((jobId) => {
    cleanup.push(jobId)
    return { success: true }
  })
  env.runtime.spawn = (_helper, args) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    argsByAttempt.push(args)
    setImmediate(() => {
      child.stdout.write('APPLAN2_PID:22\nAPPLAN2_PGID:22\n')
      nextLaunch?.resolve(child)
      if (args[1].endsWith('ffmpeg.exe')) findConversion?.resolve({ child, args })
    })
    return child
  }
  const harness = {
    ...env,
    cleanupCalls: cleanup,
    argsByAttempt,
    onConversion() {
      findConversion = Promise.withResolvers()
      return findConversion.promise
    },
    setInspect(callback) { inspect = callback },
    row: (job) => DownloadJob.findByPk(job.id),
    async create() {
      const media = await MediaItem.create({
        platform: 'youtube', source_url: 'https://www.youtube.com/watch?v=synthetic01', title: 'Synthetic'
      })
      return env.service.createDownloadJob({ mediaItemId: media.id, outputFormat: 'mp3', audioBitrateKbps: 192 })
    },
    async start(job) {
      nextLaunch = Promise.withResolvers()
      const done = env.service.executeDownloadJob(job.id).catch(error => error)
      const child = await Promise.race([nextLaunch.promise, done.then(result => { throw result })])
      return { done, child }
    },
    async seedPartial(job, child) {
      const temp = env.cleanup.getJobTemporaryWorkspacePath(job.id, workspace)
      const partial = join(temp, `synthetic [job-${job.id}].m4a.part`)
      await writeFile(partial, Buffer.alloc(4000), { flag: 'wx' })
      child.stdout.write('[download] 10% APPLAN2_FORMAT:"251" APPLAN2_PROGRESS:' +
        JSON.stringify({ status: 'downloading', downloaded_bytes: 4000, total_bytes: 15000,
          filename: partial }) + '\n')
      return partial
    },
    fail(child) {
      child.stderr.write('ERROR: Connection timed out\n')
      child.emit('close', 1, null)
    }
  }
  try {
    return await action(harness)
  } finally {
    await env.close()
  }
}

const [phase, childDirectory] = process.argv.slice(2)
if (phase === 'finalizing-seed' || phase === 'finalizing-restore') {
  assert.match(childDirectory, /^finalizing-[a-z0-9]+$/i)
  const workspace = join(scope, childDirectory)
  assert.equal(await realpath(workspace), workspace)
  await withFixture(workspace, async (h) => {
    let analyzerCalls = 0
    h.analyzer.setAnalyzerForTesting(async (url) => {
      analyzerCalls++
      return h.analyzer.parseMediaMetadata({ id: 'synthetic', title: 'Synthetic', duration: 2,
        formats: [{ format_id: 'combined', ext: 'mp4', protocol: 'https', width: 640, height: 360,
          vcodec: 'avc1.640028', acodec: 'mp4a.40.2', dynamic_range: 'SDR', filesize: 200000 }]
      }, 'youtube', url)
    })
    h.runtime.probe = async () => ({ stdout: JSON.stringify({
      format: { format_name: 'mov,mp4', duration: '2.0' },
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High', width: 640, height: 360, pix_fmt: 'yuv420p' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', profile: 'LC' }
      ]
    }) })
    const localFixture = join(scope, 'comparison', 'inputs', 'normalization-required.mp4')
    if (phase === 'finalizing-seed') {
      const media = await h.models.MediaItem.create({
        platform: 'youtube', source_url: 'https://www.youtube.com/watch?v=synthetic01', title: 'Synthetic'
      })
      const job = await h.service.createDownloadJob({
        mediaItemId: media.id, outputFormat: 'mp4', quality: '360p', videoDownloadMode: 'editing'
      })
      const conversion = h.onConversion()
      const { child, done } = await h.start(job)
      const source = join(h.cleanup.getJobTemporaryWorkspacePath(job.id, workspace), `synthetic [job-${job.id}].mp4`)
      await copyFile(localFixture, source, 1)
      const size = (await stat(source)).size
      child.stdout.write('[download] 100% APPLAN2_FORMAT:"combined" APPLAN2_PROGRESS:' +
        JSON.stringify({ status: 'finished', downloaded_bytes: size, total_bytes: size, filename: source }) + '\n')
      child.stdout.write('APPLAN2_FINAL_FILE:' + source + '\n')
      child.emit('close', 0, null)
      const converting = await Promise.race([conversion, done.then(result => { throw result })])
      assert.ok(converting.args[1].endsWith('ffmpeg.exe'))
      await writeFile(converting.args.at(-1), Buffer.alloc(400), { flag: 'wx' })
      await h.service.shutdownActiveDownloads({ timeoutMs: 1500 })
      await done
      assert.equal((await h.row(job)).status, 'queued')
      assert.equal((await stat(source)).size, size)
    } else {
      h.runtime.isOnline = false
      const ids = []
      await h.recovery.recoverInterruptedDownloadJobs({ isOnline: false, enqueue: id => ids.push(id) })
      const [job] = await h.models.DownloadJob.findAll()
      assert.deepEqual(ids, [job.id])
      assert.equal(job.progress, 99)
      const conversion = h.onConversion()
      const { done } = await h.start(job)
      const { child, args } = await conversion
      assert.equal(analyzerCalls, 0)
      assert.equal(h.argsByAttempt.length, 1)
      assert.ok(args[1].endsWith('ffmpeg.exe'))
      await copyFile(localFixture, args.at(-1), 1)
      child.emit('close', 0, null)
      const result = await done
      assert.equal(result.job?.status, 'completed')
      assert.equal(result.job?.transfer_checkpoint, null)
    }
    console.log(phase + ' verified')
  })
} else if (phase === 'shutdown-seed' || phase === 'shutdown-restore') {
  assert.match(childDirectory, /^offline-shutdown-[a-z0-9]+$/i)
  const workspace = join(scope, childDirectory)
  assert.equal(await realpath(workspace), workspace)
  await withFixture(workspace, async (h) => {
    h.runtime.isOnline = false
    if (phase === 'shutdown-seed') {
      const job = await h.create()
      const { child, done } = await h.start(job)
      await h.seedPartial(job, child)
      const inspecting = Promise.withResolvers()
      const release = Promise.withResolvers()
      h.setInspect(async (...args) => {
        inspecting.resolve()
        await release.promise
        return verifyJobPartialDownload(...args)
      })
      const shutdown = h.service.shutdownActiveDownloads({ timeoutMs: 1500 })
      await inspecting.promise
      const completedEarly = await Promise.race([shutdown.then(() => true), delay(150, false)])
      release.resolve()
      await shutdown
      await done
      assert.equal(completedEarly, false, 'the app must wait for the durable boundary before closing SQLite')
      assert.equal((await h.row(job)).status, 'queued')
    } else {
      const restored = []
      await h.recovery.recoverInterruptedDownloadJobs({ isOnline: false, enqueue: id => restored.push(id) })
      const row = (await h.models.DownloadJob.findAll())[0]
      assert.equal(row.status, 'interrupted')
      assert.deepEqual(row.toJSON().retainedTransfer, { bytes: 4000, total: 15000, confidence: 'exact' })
      assert.deepEqual(restored, [])
      await h.network.resumeInterruptedNetworkJobs({ isOnline: true, enqueue: id => restored.push(id) })
      assert.deepEqual(restored, [row.id])
    }
    console.log(phase + ' verified')
  })
} else {
  test('R4.27 interrupted local finalizing restarts offline without acquisition', async () => {
    const workspace = await mkdtemp(join(scope, 'finalizing-'))
    for (const operation of ['finalizing-seed', 'finalizing-restore']) {
      const response = await exec(process.execPath, [process.argv[1], operation, workspace.split(/[\\/]/).at(-1)], {
        cwd: process.cwd(), windowsHide: true, timeout: 15000
      })
      assert.match(response.stdout, new RegExp(operation + ' verified'))
    }
  })

  test('D-GATE C3.3-D06 graceful offline shutdown and fresh offline startup', async () => {
    const workspace = await mkdtemp(join(scope, 'offline-shutdown-'))
    for (const operation of ['shutdown-seed', 'shutdown-restore']) {
      const response = await exec(process.execPath, [process.argv[1], operation, workspace.split(/[\\/]/).at(-1)], {
        cwd: process.cwd(), windowsHide: true, timeout: 15000
      })
      assert.match(response.stdout, new RegExp(operation + ' verified'))
    }
  })

  test('D-GATE remaining five C3.3 checks at the managed boundaries', async (t) => {
    await withFixture(await mkdtemp(join(scope, 'entry-gate-')), async (h) => {
      const empty = () => {}
      await t.test('C3.3-C05 thrown local verification preserves owned data', async () => {
        const job = await h.create()
        const { child, done } = await h.start(job)
        const partial = await h.seedPartial(job, child)
        h.setInspect(() => { throw Object.assign(new Error('fixture unreadable'), { code: 'EACCES' }) })
        h.fail(child)
        await done
        h.setInspect(null)
        assert.equal((await h.row(job)).status, 'interrupted')
        assert.equal((await h.row(job)).downloaded_bytes, 0)
        assert.equal((await stat(partial)).size, 4000)
        assert.deepEqual(h.cleanupCalls, [])
        const enqueued = []
        await h.network.resumeInterruptedNetworkJobs({ isOnline: true, enqueue: id => enqueued.push(id) })
        assert.deepEqual(enqueued, [job.id])
        assert.deepEqual((await h.row(job)).toJSON().retainedTransfer, { bytes: 4000, total: 15000, confidence: 'exact' })
      })

      await t.test('C3.3-D11 timeout while pause signal is in flight preserves manual intent', async () => {
        const job = await h.create()
        const { child, done } = await h.start(job)
        await h.seedPartial(job, child)
        const entered = Promise.withResolvers()
        const signal = Promise.withResolvers()
        h.runtime.gracefullyInterrupt = async () => {
          entered.resolve()
          await signal.promise
          return { success: true }
        }
        const paused = h.queue.pauseDownloadJob(job.id)
        await entered.promise
        h.fail(child)
        signal.resolve()
        assert.equal((await paused).outcome, 'paused')
        await done
        h.runtime.gracefullyInterrupt = null
        const recovered = await h.network.resumeInterruptedNetworkJobs({ isOnline: true, enqueue: empty })
        assert.equal(recovered.resumedJobIds.includes(job.id), false)
        assert.equal((await h.row(job)).status, 'paused')
      })

      await t.test('C3.3-D12 reconnection before interruption settles recovers once', async () => {
        const job = await h.create()
        const { child, done } = await h.start(job)
        await h.seedPartial(job, child)
        const entered = Promise.withResolvers()
        const release = Promise.withResolvers()
        h.setInspect(async (...args) => {
          entered.resolve()
          await release.promise
          return verifyJobPartialDownload(...args)
        })
        h.fail(child)
        await entered.promise
        assert.deepEqual((await h.network.resumeInterruptedNetworkJobs({ isOnline: true, enqueue: empty })).resumedJobIds, [])
        const admission = Promise.withResolvers()
        const ids = []
        h.queue.setExecutorForTesting(async (id) => { ids.push(id); admission.resolve() })
        release.resolve()
        await done
        await admission.promise
        assert.deepEqual(ids, [job.id])
        h.queue.resetExecutorForTesting()
        h.setInspect(null)
      })

      await t.test('C3.3-D13 concurrent cancellation serializes with recovery admission', async () => {
        const job = await h.create()
        const { child, done } = await h.start(job)
        await h.seedPartial(job, child)
        h.fail(child)
        await done
        const entered = Promise.withResolvers()
        const release = Promise.withResolvers()
        const admitted = []
        const recovering = h.network.resumeInterruptedNetworkJobs({
          isOnline: true,
          enqueue: id => admitted.push(id),
          testHooks: { afterRecoveryLock: async () => { entered.resolve(); await release.promise } }
        })
        await entered.promise
        const cancelling = h.queue.cancelDownloadJob(job.id)
        release.resolve()
        await recovering
        assert.equal((await cancelling).outcome, 'cancelled')
        assert.deepEqual(admitted, [job.id])
        assert.equal((await h.row(job)).status, 'cancelled')
        assert.deepEqual((await h.network.resumeInterruptedNetworkJobs({ isOnline: true, enqueue: empty })).resumedJobIds, [])
      })

      await t.test('C3.3-E15 resumed acquisition uses the same selected native arguments', async () => {
        const job = await h.create()
        const first = await h.start(job)
        await h.seedPartial(job, first.child)
        assert.equal((await h.queue.pauseDownloadJob(job.id)).outcome, 'paused')
        await first.done
        const fresh = h.argsByAttempt.at(-1)
        assert.equal((await h.queue.resumeDownloadJob(job.id, { isOnline: true, enqueue: empty })).outcome, 'resumed')
        const resumed = await h.start(job)
        assert.deepEqual(h.argsByAttempt.at(-1), fresh)
        assert.equal((await h.queue.pauseDownloadJob(job.id)).outcome, 'paused')
        await resumed.done
      })
    })
  })
}
process.on('exit', () => { dns.promises.lookup = lookup })
