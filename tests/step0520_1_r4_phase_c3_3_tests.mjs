import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  captureTransferCheckpoint,
  getRetainedTransfer,
  readTransferCheckpoint,
  reconcileTransferCheckpoint
} from '../src/main/backend/coreModules/liveProgress/transferContinuity.js'
import { createTransferProgress } from '../src/main/backend/coreModules/liveProgress/transferProgress.js'
import { describeTransfer } from '../src/main/backend/coreModules/downloadOptimization/transferPolicy.js'
import { getPartialRecoveryDisposition } from '../src/main/backend/services/downloadCleanupService.js'

const execution = { downloadPath: 'synthetic', transfer: describeTransfer({ outputFormat: 'mp3' }) }
const partial = (job, bytes, options = {}) => ({
  isResumable: true,
  reconciledBytes: bytes,
  files: [{ path: `sample [job-${job.id}].m4a.part`, size: bytes, owned: true, ...options }]
})

function seed(bitrate, confidence = 'exact') {
  const job = { id: bitrate, media_id: 1, output_format: 'mp3', audio_bitrate_kbps: bitrate,
    status: 'paused', downloaded_bytes: 4000 }
  const total = confidence === 'unknown' ? null : 15000
  job.transfer_checkpoint = captureTransferCheckpoint(job, execution, {
    bytes: 4000, total, streams: [{ id: '251', bytes: total, confidence }]
  })
  job.transfer_checkpoint = reconcileTransferCheckpoint(job, execution.downloadPath, partial(job, 4000))
  return job
}

function pause(job, bytes, { counters = [bytes], event = {}, verification = partial(job, bytes),
  selected = execution } = {}) {
  const live = createTransferProgress(job.downloaded_bytes)
  live.select(selected.transfer)
  for (const count of counters) {
    live.consume({ status: 'downloading', downloaded_bytes: count, ...event }, '251')
  }
  const transfer_checkpoint = captureTransferCheckpoint(job, selected, {
    ...live.checkpoint(), bytes, inconclusive: live.hasInconclusiveSize(), streams: live.streamSizes()
  }, verification)
  return {
    live: live.snapshot(),
    job: { ...job, downloaded_bytes: bytes, transfer_checkpoint: reconcileTransferCheckpoint(
      { ...job, transfer_checkpoint }, selected.downloadPath, verification
    ) }
  }
}

test('C3.3 advancing retained bytes preserve exact and estimated totals without making the live total determinate', () => {
  for (const bitrate of [128, 192, 320]) {
    for (const confidence of ['exact', 'estimated', 'unknown']) {
      let job = seed(bitrate, confidence)
      const total = confidence === 'unknown' ? null : 15000
      for (const [bytes, counters] of [[4000, []], [4001, [4001]], [4500, [4200, 4400, 4500]], [13000, [13000]]]) {
        const resumed = pause(job, bytes, { counters })
        assert.equal(resumed.live.total, null)
        assert.equal(resumed.live.percent, null)
        job = resumed.job
        assert.deepEqual(getRetainedTransfer(job), { bytes, total, confidence })
        assert.ok(Buffer.byteLength(job.transfer_checkpoint) <= 2048)
      }
    }
  }
})

test('C3.3 contradictory sizes, unassociated advances and changed plans cannot inherit a total', () => {
  const job = seed(192)
  const run = (bytes, options) => getRetainedTransfer(pause(job, bytes, options).job)
  assert.deepEqual(run(15001), { bytes: 15001, total: null, confidence: 'unknown' })
  assert.equal(run(4500, { counters: [4400] }).total, null)
  assert.equal(run(4500, { verification: partial(job, 4500, { owned: false }) }).total, null)
  assert.equal(run(4500, { verification: partial(job, 4500, { path: 'other [job-99].m4a.part' }) }).total, null)
  assert.equal(run(4500, { selected: { ...execution, downloadPath: 'other' } }).total, null)
  assert.equal(run(4500, { verification: { isResumable: false } }), null)
  const estimate = pause(seed(192, 'estimated'), 4500, { event: { total_bytes_estimate: 18000 } })
  assert.deepEqual(getRetainedTransfer(estimate.job),
    { bytes: 4500, total: 18000, confidence: 'estimated' })
})

test('C3.3 incomplete active evidence retains the old record without exposing it as a new verified checkpoint', () => {
  const job = seed(320)
  const snapshot = { bytes: 4500, total: null, inconclusive: true }
  const raw = captureTransferCheckpoint(job, execution, snapshot)
  assert.equal(raw, job.transfer_checkpoint)
  const advanced = { ...job, downloaded_bytes: 4500, transfer_checkpoint: raw }
  assert.equal(readTransferCheckpoint(advanced).bytes, 4000)
  assert.equal(getRetainedTransfer(advanced), null)
  assert.equal(getPartialRecoveryDisposition(null), 'preserve')
  assert.equal(getPartialRecoveryDisposition({ isUnsafe: true }), 'preserve')
  assert.equal(getPartialRecoveryDisposition({ isValid: true, isConsistent: false }), 'preserve')
  assert.equal(getPartialRecoveryDisposition({ isMissing: true }), 'missing')
  assert.equal(getPartialRecoveryDisposition({ isValid: true, isConsistent: true, reconciledBytes: 4500 }), 'reusable')
})
