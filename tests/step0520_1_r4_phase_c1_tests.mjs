import assert from 'node:assert/strict'
import test from 'node:test'
import { createProgressCheckpoint } from '../src/main/backend/coreModules/liveProgress/progressCheckpoint.js'
import { createTransferProgress } from '../src/main/backend/coreModules/liveProgress/transferProgress.js'
import { describeTransfer } from '../src/main/backend/coreModules/downloadOptimization/transferPolicy.js'
import { formatDownloadSpeed } from '../src/renderer/src/utils/downloadPresentation.js'

test('C1-DB worker release drains all eight completion-boundary timings', async () => {
  for (let delay = 0; delay < 8; delay++) {
    const calls = []
    const held = Promise.withResolvers()
    const checkpoint = createProgressCheckpoint((value) => {
      calls.push(value.bytes)
      if (value.bytes === 1) return held.promise
    })
    checkpoint.schedule({ bytes: 1 })
    await Promise.resolve()
    held.resolve()
    const arrival = Promise.withResolvers()
    const later = (remaining) => {
      if (remaining > 0) {
        queueMicrotask(() => later(remaining - 1))
        return
      }
      checkpoint.schedule({ bytes: 2 })
      arrival.resolve()
    }
    later(delay)
    await arrival.promise
    assert.equal(await checkpoint.flush(), null)
    assert.deepEqual(calls, [1, 2], `release timing ${delay}`)
  }
})

test('C1-DB barrier coalesces mixed fields, awaits accepted work and excludes a later held write', async () => {
  const first = Promise.withResolvers()
  const third = Promise.withResolvers()
  const secondStarted = Promise.withResolvers()
  const batches = []
  let inFlight = 0
  const checkpoint = createProgressCheckpoint(async (record) => {
    assert.equal(++inFlight, 1)
    batches.push(record)
    if (batches.length === 1) await first.promise
    if (batches.length === 2) {
      secondStarted.resolve()
      checkpoint.schedule({ progress: 95 })
    }
    if (batches.length === 3) await third.promise
    inFlight--
  })
  assert.equal(await checkpoint.flush(), null)
  checkpoint.schedule({ bytes: [1, 100, true] })
  checkpoint.schedule({ progress: 5 })
  await Promise.resolve()
  checkpoint.schedule({ progress: 10, bytes: [2, 110, true] })
  checkpoint.schedule({ bytes: [8, 80, false] })
  const barrier = checkpoint.flush()
  let resolved = false
  barrier.then(() => { resolved = true })
  await Promise.resolve()
  assert.equal(resolved, false)
  first.resolve()
  try {
    await secondStarted.promise
    assert.equal(await barrier, null)
    assert.deepEqual(batches.slice(0, 2), [
      { progress: 5, bytes: [1, 100, true] }, { progress: 10, bytes: [8, 80, false] }
    ])
  } finally {
    third.resolve()
  }
  assert.equal(await checkpoint.flush(), null)
  assert.equal(batches.at(-1).progress, 95)
})

test('C1-DB failed async batch rejects its barrier without retry or unhandled rejection', async () => {
  const held = Promise.withResolvers()
  let calls = 0
  const checkpoint = createProgressCheckpoint(() => {
    calls++
    return held.promise
  })
  checkpoint.schedule({ progress: 5 })
  await Promise.resolve()
  checkpoint.schedule({ progress: 10 })
  const flushing = checkpoint.flush()
  const failure = Error('fixture SQLite rejection')
  held.reject(failure)
  assert.equal(await flushing, failure)
  checkpoint.schedule({ progress: 15 })
  assert.equal(await checkpoint.flush(), failure)
  assert.equal(calls, 1)
  const noReason = createProgressCheckpoint(() => Promise.reject())
  noReason.schedule({ progress: 5 })
  assert.match((await noReason.flush()).message, /checkpoint write failed/)
})

test('C1-RATE deterministic sampling, duplicate, stall and sparse progress boundaries', () => {
  let now = 0
  const transfer = createTransferProgress(0, () => now)
  transfer.select(describeTransfer({ video: { formatId: 'v', protocol: 'https', fileSize: 2000 } }))
  const at = (time, downloaded_bytes, status = 'downloading') => {
    now = time
    transfer.consume({ status, downloaded_bytes }, 'v')
    return transfer.snapshot()
  }
  assert.equal(at(0, 10).speed, null)
  assert.equal(at(100, 25).speed, null)
  assert.equal(at(249, 60).speed, null)
  const active = at(250, 60)
  assert.equal(active.speed, 200)
  assert.equal(active.eta, 10)
  assert.equal(at(1250, 60).speed, 200)
  assert.equal(at(3248, 60).stalled, false)
  const stalled = at(3249, 60)
  assert.equal(stalled.speed, null)
  assert.equal(stalled.eta, null)
  assert.equal(at(3400, 500).speed, null)
  assert.equal(at(4400, 750).speed, 250)
  assert.equal(at(8400, 800).speed, null)
  assert.equal(at(12400, 850).eta, null)
  at(12410, 900, 'finished')
  transfer.finish('merging')
  assert.equal(transfer.snapshot().percent, 100)
  assert.equal(transfer.snapshot().speed, null)
})

test('C1-RATE fractional positive rate survives unknown size and ambiguous identity stays conservative', () => {
  let now = 0
  const audio = createTransferProgress(0, () => now)
  audio.select(describeTransfer({ outputFormat: 'mp3' }))
  audio.consume({ status: 'downloading', downloaded_bytes: 100 }, 'audio')
  now = 2500
  audio.consume({ status: 'downloading', downloaded_bytes: 101 }, 'audio')
  assert.equal(audio.snapshot().speed, 0.4)
  assert.equal(audio.snapshot().eta, null)
  assert.equal(formatDownloadSpeed(audio.snapshot().speed), '<1 B/s')
  const split = createTransferProgress(0, () => now)
  split.select(describeTransfer({ video: { formatId: 'v', protocol: 'm3u8_native', fileSize: 2000 },
    audio: { formatId: 'a', protocol: 'https', fileSize: 500 } }))
  split.consume({ status: 'downloading', downloaded_bytes: 100 }, 'v')
  now += 1000
  split.consume({ status: 'downloading', downloaded_bytes: 200 }, 'v')
  assert.equal(split.snapshot().speed, 100)
  split.consume({ status: 'downloading', downloaded_bytes: 300 })
  assert.equal(split.snapshot().speed, null)
  assert.equal(split.snapshot().total, null)
  assert.equal(split.snapshot().percent, null)
})

test('C1-RATE resumed split transfer establishes a new baseline at its first nonzero audio count', () => {
  let now = 0
  const live = createTransferProgress(5000, () => now)
  live.select(describeTransfer({ video: { formatId: 'v', fileSize: 20000, protocol: 'm3u8_native' },
    audio: { formatId: 'a', fileSize: 20000, protocol: 'https' } }))
  const at = (time, id, downloaded_bytes) => {
    now = time
    live.consume({ status: 'downloading', downloaded_bytes }, id)
    return live.snapshot()
  }
  assert.equal(at(0, 'v', 5000).speed, null)
  assert.equal(at(500, 'v', 5500).speed, 1000)
  const firstAudio = at(1000, 'a', 10000)
  assert.equal(firstAudio.speed, null)
  assert.equal(firstAudio.eta, null)
  assert.equal(firstAudio.bytes, 15500)
  assert.equal(firstAudio.percent, 38.8)
  assert.equal(at(1500, 'a', 10500).speed, 1000)
  const fresh = createTransferProgress(0, () => now)
  assert.notEqual(fresh.snapshot().attempt, live.snapshot().attempt)
  assert.equal(fresh.snapshot().bytes, 0)
  assert.equal(fresh.snapshot().speed, null)
})
