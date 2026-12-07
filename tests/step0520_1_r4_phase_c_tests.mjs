import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createTransferProgress, readProgressFormatId } from '../src/main/backend/coreModules/liveProgress/transferProgress.js'
import { createLineReader, MAX_OUTPUT_LINE } from '../src/main/backend/coreModules/liveProgress/lineReader.js'
import { createProgressCheckpoint } from '../src/main/backend/coreModules/liveProgress/progressCheckpoint.js'
import { describeTransfer } from '../src/main/backend/coreModules/downloadOptimization/transferPolicy.js'

const media = (videoSize, audioSize, isApproximate = false) => describeTransfer({
  video: { formatId: 'v', fileSize: videoSize, isApproximate, protocol: 'm3u8_native' },
  ...(audioSize !== undefined ? { audio: { formatId: 'a', fileSize: audioSize, protocol: 'https' } } : {})
})
const event = (downloaded_bytes, total_bytes, status = 'downloading') => ({ downloaded_bytes, total_bytes, status })

test('C-BYTE weighted combined, separate, estimated and unknown totals', () => {
  let time = 0
  const clock = () => time += 300
  for (const [bytes, total, percent] of [[68000000, 88700000, 76.7], [85000000, 260400000, 32.6]]) {
    const transfer = createTransferProgress(0, clock)
    transfer.select(media(total))
    transfer.consume(event(bytes, total), 'v')
    assert.equal(transfer.snapshot().percent, percent)
  }
  const pair = createTransferProgress(0, clock)
  pair.select(media(95_000_000, 5_000_000))
  assert.equal(pair.consume(event(95_000_000, 95_000_000, 'finished'), 'v'), false)
  assert.equal(pair.snapshot().percent, 95)
  assert.equal(pair.snapshot().bytes, 95_000_000)
  assert.equal(pair.consume(event(95_000_000, 95_000_000, 'finished'), 'v'), false)
  assert.equal(pair.consume(event(5_000_000, 5_000_000, 'finished'), 'a'), true)
  pair.finish('merging')
  assert.equal(pair.snapshot().percent, 100)
  assert.equal(pair.snapshot().speed, null)
  const missing = createTransferProgress(0, clock)
  missing.select(media(95_000_000, null))
  missing.consume(event(95_000_000, 95_000_000, 'finished'), 'v')
  assert.equal(missing.snapshot().total, null)
  assert.equal(missing.snapshot().percent, null)
  const estimate = createTransferProgress(0, clock)
  estimate.select(media(1000, undefined, true))
  estimate.consume(event(100), 'v')
  assert.equal(estimate.snapshot().confidence, 'estimated')
  estimate.consume(event(100, 2000), 'v')
  assert.equal(estimate.snapshot().confidence, 'exact')
  assert.equal(estimate.snapshot().percent, 5)
})

test('C-BYTE invalid values, ambiguous identity and MP3 stay conservative', () => {
  let time = 0
  const clock = () => time += 300
  const invalid = createTransferProgress(0, clock)
  invalid.select(media(Number.MAX_SAFE_INTEGER, 1))
  invalid.consume(event(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), 'v')
  invalid.consume(event(1, 1), 'a')
  assert.equal(invalid.snapshot().total, null)
  assert.equal(invalid.snapshot().bytes, Number.MAX_SAFE_INTEGER)
  invalid.consume(event(Infinity, 1), 'a')
  invalid.consume(event(-1, 1), 'a')
  assert.equal(invalid.snapshot().bytes, Number.MAX_SAFE_INTEGER)
  const unknown = createTransferProgress(0, clock)
  unknown.select(media(90, 10))
  unknown.consume(event(45, 90))
  assert.equal(unknown.snapshot().total, null)
  assert.equal(unknown.snapshot().bytes, 45)
  const mp3 = createTransferProgress(0, clock)
  mp3.select(describeTransfer({ outputFormat: 'mp3' }))
  mp3.consume(event(50, 500), 'source-audio')
  assert.equal(mp3.snapshot().percent, 10)
  assert.notEqual(mp3.snapshot().attempt, unknown.snapshot().attempt)
})

test('C-TIME monotonic speed and ETA, resume, stalls and recalculation', () => {
  let time = 0
  const transfer = createTransferProgress(5000, () => time)
  transfer.select(media(10_000, 5000))
  transfer.consume(event(5000, 10_000), 'v')
  assert.equal(transfer.snapshot().speed, null)
  assert.equal(transfer.snapshot().percent, null)
  transfer.consume(event(0, 5000), 'a')
  time = 500
  transfer.consume(event(5500, 10_000), 'v')
  assert.equal(transfer.snapshot().speed, 1000)
  assert.equal(transfer.snapshot().eta, 10)
  time = 800
  transfer.consume(event(5500, 20_000), 'v')
  assert.equal(transfer.snapshot().eta, 20)
  time = 3600
  transfer.consume(event(5500, 20_000), 'v')
  assert.equal(transfer.snapshot().speed, null)
  assert.equal(transfer.snapshot().eta, null)
  assert.equal(transfer.snapshot().stalled, true)
  time = 3800
  transfer.consume(event(5700, 20_000), 'v')
  assert.equal(transfer.snapshot().speed, null)
  time = 4300
  transfer.consume(event(0, 5000), 'a')
  assert.equal(transfer.snapshot().bytes, 5700)
  time = 4350
  transfer.consume(event(6000, 20_000), 'v')
  time = 4800
  assert.equal(transfer.snapshot().bytes, 6000)
  transfer.finish('merging')
  assert.equal(transfer.snapshot().eta, null)
  const estimate = createTransferProgress(0, () => time)
  estimate.select(media(10000, undefined, true))
  estimate.consume(event(1000), 'v')
  time += 500
  estimate.consume(event(2000), 'v')
  assert.equal(estimate.snapshot().confidence, 'estimated')
  assert.equal(estimate.snapshot().eta, 4)
  assert.equal(createTransferProgress().snapshot().bytes, 0)
})

test('C-LIVE bounded UTF-8 records survive split chunks and oversized lines', () => {
  const received = []
  const input = new PassThrough()
  const reader = createLineReader((line) => received.push(line.trim()))
  input.setEncoding('utf8')
  input.on('data', reader.push)
  const utf8 = Buffer.from('snow ☃\r\nother\n')
  input.write(utf8.subarray(0, 6))
  input.write(utf8.subarray(6))
  for (let i = 0; i < 8; i++) input.write('x'.repeat(MAX_OUTPUT_LINE))
  input.write('APPLAN2_FINAL_FILE:ignored\nAPPLAN2_FINAL_FILE:valid')
  reader.finish()
  assert.deepEqual(received, ['snow ☃', 'other', 'APPLAN2_FINAL_FILE:valid'])
  const line = '[download] 33% APPLAN2_FORMAT:"v" APPLAN2_PROGRESS:{}'
  assert.equal(readProgressFormatId(line, line.indexOf('APPLAN2_PROGRESS:')), 'v')
  const missingId = line.replace('"v"', 'NA')
  assert.equal(readProgressFormatId(missingId, missingId.indexOf('APPLAN2_PROGRESS:')), null)
})

test('C-DB coalesces 1000 checkpoints while one write is blocked and reports failure', async () => {
  const calls = []
  let release
  const blocked = new Promise((resolve) => { release = resolve })
  const checkpoint = createProgressCheckpoint(async (value) => {
    calls.push(value)
    if (calls.length === 1) await blocked
  })
  checkpoint.schedule({ bytes: [1], progress: 5 })
  await Promise.resolve()
  for (let i = 2; i <= 1000; i++) checkpoint.schedule({ bytes: [i] })
  checkpoint.schedule({ progress: 95 })
  release()
  assert.equal(await checkpoint.flush(), null)
  assert.deepEqual(calls, [{ bytes: [1], progress: 5 }, { bytes: [1000], progress: 95 }])
  const failure = Error('controlled write error')
  const failed = createProgressCheckpoint(() => { throw failure })
  failed.schedule({ bytes: [1] })
  assert.equal(await failed.flush(), failure)
})

test('C-LIVE records parser and snapshot cost for 10,000 synthetic records', () => {
  let time = 0
  const progress = createTransferProgress(0, () => time)
  progress.select(media(10000))
  const read = createLineReader((line) => progress.consume(JSON.parse(line), 'v'))
  const started = performance.now()
  const cpu = process.cpuUsage()
  for (let i = 1; i <= 10000; i++) {
    time = i
    read.push(`{"downloaded_bytes":${i},"total_bytes":10000,"status":"downloading"}\n`)
  }
  time += 250
  const snapshot = progress.snapshot()
  assert.equal(snapshot.bytes, 10000)
  assert.ok(snapshot.sequence < 50)
  const usage = process.cpuUsage(cpu)
  console.log(JSON.stringify({ stage: 'parser_tracker_fixture', events: 10000, snapshotSequence: snapshot.sequence,
    snapshotBytes: Buffer.byteLength(JSON.stringify(snapshot)), wallMs: Math.round(performance.now() - started),
    cpuMicros: usage.user + usage.system }))
})
