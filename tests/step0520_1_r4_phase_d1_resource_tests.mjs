import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { copyFile, mkdtemp, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createManagedEnv } from './step0520_1_r4_phase_c3_2_tests.mjs'
import {
  createEditingProcessingBudget, editingThreadBudget
} from '../src/main/backend/coreModules/resourceManagement/editingThreadBudget.js'
import { normalizeDownloadJob } from '../src/renderer/src/utils/downloadPresentation.js'

const video = { video: true, audio: false }
const both = { video: true, audio: true }
const light = { video: false, audio: false }
const signal = () => new AbortController().signal

test('D1 reproduces the former over-allocation and defers a second operation until the first settles', async () => {
  assert.equal(editingThreadBudget(4, 1) + editingThreadBudget(4, 2), 6)
  const budget = createEditingProcessingBudget(4)
  const first = await budget.acquire(Symbol(), both, signal())
  let waiting = 0
  const second = budget.acquire(Symbol(), video, signal(), () => waiting++)
  assert.deepEqual(budget.snapshot(), { capacity: 4, allocated: 4, active: 1, waiting: 1, heavy: false })
  assert.equal(waiting, 1)
  assert.deepEqual([first.decoder, first.encoder, first.audioEncoder, first.filters], [1, 1, 1, 1])
  assert.equal(first.release(), true)
  const lease = await second
  assert.equal(first.release(), false)
  assert.equal(budget.snapshot().active, 1)
  lease.release()
  assert.equal(budget.snapshot().allocated, 0)
})

test('D1 uses remaining CPU capacity for the other job and serializes only incompatible heavy requests', async () => {
  const budget = createEditingProcessingBudget(11)
  const left = await budget.acquire(Symbol(), { ...video, companion: true }, signal())
  const right = await budget.acquire(Symbol(), video, signal())
  assert.equal(budget.snapshot().active, 2)
  assert.ok(budget.snapshot().allocated <= budget.snapshot().capacity)
  left.release()
  right.release()
  const large = await budget.acquire(Symbol(), { ...light, heavy: true }, signal())
  const count = []
  const nextLarge = budget.acquire(Symbol(), { ...light, heavy: true }, signal(), () => count.push('heavy waiting'))
  const nextLight = budget.acquire(Symbol(), light, signal(), () => count.push('later request waiting'))
  assert.deepEqual(count, ['heavy waiting', 'later request waiting'])
  large.release()
  const results = await Promise.all([nextLarge, nextLight])
  assert.equal(budget.snapshot().active, 2)
  results.forEach(lease => lease.release())
  assert.equal(budget.snapshot().heavy, false)
})

test('D1 abort removes only the waiting attempt, releases FIFO, and rejects stale releases', async () => {
  const budget = createEditingProcessingBudget(2)
  const owner = Symbol()
  const holder = await budget.acquire(owner, both, signal())
  assert.throws(() => budget.acquire(owner, video, signal()), /already owns/)
  const aborter = new AbortController()
  const waiting = budget.acquire(Symbol(), video, aborter.signal)
  const survivor = budget.acquire(Symbol(), light, signal())
  aborter.abort()
  assert.equal(await waiting, null)
  assert.equal(budget.snapshot().waiting, 1)
  holder.release()
  const next = await survivor
  next.release()
  const reused = await budget.acquire(owner, light, signal())
  assert.equal(holder.release(), false)
  assert.equal(budget.snapshot().active, 1)
  reused.release()
})

test('D1 production dispatch preserves an active encode and cancels or recovers only the waiting attempt', async () => {
  const scope = resolve('dist-store', 'STEP_0520_1_R4_PHASE_D1_ACTUAL_ACCELERATION_TEST_WORKSPACE')
  assert.equal(await realpath(scope), scope)
  const dir = await mkdtemp(join(scope, 'managed-reservations-'))
  const env = await createManagedEnv(dir, { availableThreads: 4 })
  const fixture = join(scope, 'comparison', 'inputs', 'video-and-audio.mp4')
  const { DownloadJob, MediaItem } = env.models
  const children = []
  env.cleanup.setCleanupHandlerForTesting(() => ({ success: true }))
  env.runtime.probe = async (_exe, args) => {
    const encoded = args.at(-1).includes('editing-')
    const acquisition = args.at(-1).includes('[job-') && !encoded
    return { stdout: JSON.stringify({
      format: { format_name: 'mov,mp4', duration: '2.0' },
      streams: [
        { index: 0, codec_type: 'video', codec_name: acquisition ? 'vp9' : 'h264',
          profile: 'High', width: 640, height: 360, pix_fmt: 'yuv420p' },
        { index: 1, codec_type: 'audio', codec_name: acquisition ? 'opus' : 'aac', profile: 'LC' }
      ]
    }) }
  }
  env.runtime.spawn = (_helper, args) => {
    assert.match(args[1], /ffmpeg\.exe$/i)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    children.push({ args, child })
    setImmediate(() => child.stdout.write('APPLAN2_PID:22\nAPPLAN2_PGID:22\n'))
    return child
  }
  const waitFor = async (fn) => {
    for (let i = 0; i < 160; i++) {
      const value = fn()
      if (value) return value
      await delay(20)
    }
    throw new Error('Managed stage did not appear')
  }
  const createReady = async (i) => {
    const media = await MediaItem.create({ platform: 'youtube', title: 'Synthetic',
      source_url: 'https://www.youtube.com/watch?v=d1fixture0' + i })
    const job = await env.service.createDownloadJob({
      mediaItemId: media.id, outputFormat: 'mp4', quality: '360p', videoDownloadMode: 'editing'
    })
    const owned = await env.cleanup.prepareJobTemporaryWorkspace(job.id, dir)
    const input = join(owned, `fixture [job-${job.id}].mp4`)
    await copyFile(fixture, input, 1)
    await DownloadJob.update({ progress: 99, downloaded_bytes: (await stat(input)).size }, { where: { id: job.id } })
    return { job, input }
  }
  const stage = (job) => env.service.listActiveDownloadProgress().find(row => row.id === job.id)?.processing
  const admitted = new Map()
  env.queue.setExecutorForTesting(async (id) => {
    const done = env.service.executeDownloadJob(id).catch(error => error)
    admitted.set(id, { done })
    await done
  })
  const enqueue = (job) => env.queue.enqueueDownloadJob(job.id)
  try {
    const a = await createReady(1)
    const b = await createReady(2)
    const c = await createReady(3)
    enqueue(a.job)
    await waitFor(() => children[0])
    enqueue(b.job)
    await waitFor(() => stage(b.job)?.stage === 'waiting_for_processing')
    enqueue(c.job)
    assert.deepEqual(env.queue.getQueueStatus().waitingJobIds, [c.job.id])
    assert.equal(env.queue.getQueueStatus().activeCount, 2)
    assert.equal(children.length, 1)
    assert.deepEqual(stage(b.job), { stage: 'waiting_for_processing', percent: null })
    const waitingRow = (await DownloadJob.findByPk(b.job.id)).toJSON()
    const waitingView = normalizeDownloadJob({ ...waitingRow, processing: stage(b.job) })
    assert.equal(waitingView.processing.label, 'Waiting for processing resources')
    assert.equal(waitingView.processing.eta, undefined)
    assert.equal((await env.queue.cancelDownloadJob(b.job.id)).outcome, 'cancelled')
    await admitted.get(b.job.id).done
    assert.equal((await DownloadJob.findByPk(b.job.id)).status, 'cancelled')
    await waitFor(() => stage(c.job)?.stage === 'waiting_for_processing')
    children[0].child.emit('close', 1, null)
    await admitted.get(a.job.id).done
    assert.equal((await DownloadJob.findByPk(a.job.id)).status, 'failed')
    await waitFor(() => children[1])
    const d = await createReady(4)
    enqueue(d.job)
    await waitFor(() => stage(d.job)?.stage === 'waiting_for_processing')
    env.queue.stopQueueForShutdown()
    await env.service.shutdownActiveDownloads({ timeoutMs: 1500 })
    await Promise.all([admitted.get(c.job.id).done, admitted.get(d.job.id).done])
    assert.equal(children.length, 2)
    assert.equal((await DownloadJob.findByPk(c.job.id)).status, 'queued')
    assert.equal((await DownloadJob.findByPk(d.job.id)).status, 'queued')
    assert.equal((await stat(c.input)).size, (await stat(fixture)).size)
  } finally {
    env.queue.stopQueueForShutdown()
    await env.service.shutdownActiveDownloads({ timeoutMs: 1000 })
    await env.close()
  }
})
