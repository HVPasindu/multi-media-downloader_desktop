import assert from 'node:assert/strict'
import test from 'node:test'
import { describeTransfer, qualifyFragmentConcurrency } from '../src/main/backend/coreModules/downloadOptimization/transferPolicy.js'
import { createFragmentBudget } from '../src/main/backend/coreModules/resourceManagement/fragmentBudget.js'
import { DownloadError, isTransientNetworkError } from '../src/main/backend/services/downloadErrorService.js'

const stream = (protocol, formatId = 'selected', other = {}) => ({ protocol, formatId, ...other })
const eligible = describeTransfer({ video: stream('m3u8_native') })
const qualification = {
  requested: 2, permittedSlots: 4, authorized: true, downstreamEnforced: true,
  nativeDownloaderVerified: true, completeBaseline: true, throttled: false, underPressure: false
}

test('Phase B classifies selected evidence without inferring from provider or format ID', () => {
  for (const [protocol, delivery, candidate] of [
    ['https', 'direct', false], ['m3u8_native', 'native-hls', true],
    ['http_dash_segments', 'native-dash', true], ['m3u8', 'delegated', false],
    [undefined, 'unknown', false], ['custom', 'unknown', false]
  ]) {
    const plan = describeTransfer({ video: stream(protocol, 'dash_1', { url: 'private-placeholder' }) })
    assert.equal(plan.delivery, delivery)
    assert.equal(plan.fragmentCandidate, candidate)
    assert.doesNotMatch(JSON.stringify(plan), /private-placeholder/)
    assert.equal(qualifyFragmentConcurrency(plan, qualification), candidate ? 2 : null)
  }
  const mixed = describeTransfer({ video: stream('m3u8_native'), audio: stream('https', 'a') })
  assert.equal(mixed.delivery, 'mixed')
  assert.deepEqual(mixed.streams.map(({ id, role }) => [id, role]), [['selected', 'video'], ['a', 'audio']])
  assert.equal(qualifyFragmentConcurrency(mixed, qualification), null)
  assert.equal(describeTransfer({ video: stream('m3u8_native'), partial: true }).fragmentCandidate, false)
  assert.equal(describeTransfer({ video: stream('m3u8_native', 'repeated', { formatIdAmbiguous: true }) }).fragmentCandidate, false)
  assert.equal(describeTransfer({ video: stream('m3u8_native', 'same'), audio: stream('m3u8_native', 'same') }).fragmentCandidate, false)
})

test('Phase B shares selected capability with future direct, segmented and audio-only fixtures', () => {
  const plan = describeTransfer({ video: stream('https', 'future', { fileSize: Number.MAX_SAFE_INTEGER }) })
  assert.deepEqual(plan.streams[0].size, { bytes: Number.MAX_SAFE_INTEGER, confidence: 'exact' })
  const audio = describeTransfer({ outputFormat: 'mp3', audio: stream('http_dash_segments', 'sound', {
    fileSize: 99999, isApproximate: true
  }) })
  assert.deepEqual(audio.streams[0], { id: 'sound', role: 'audio', delivery: 'native-dash',
    size: { bytes: 99999, confidence: 'estimated' } })
  assert.equal(qualifyFragmentConcurrency(audio, qualification), 2)
  assert.deepEqual(describeTransfer({ outputFormat: 'mp3' }).streams[0], {
    id: null, role: 'audio', delivery: 'unknown', size: { bytes: null, confidence: 'unknown' }
  })
  for (const fileSize of [-1, Infinity, 0, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(describeTransfer({ video: stream('http', 'a', { fileSize }) }).streams[0].size,
      { bytes: null, confidence: 'unknown' })
  }
})

test('Phase B candidate slots require affirmative evidence and can downgrade only before a launch', () => {
  const choose = (values) => qualifyFragmentConcurrency(eligible, { ...qualification, ...values })
  assert.equal(choose({ requested: 1 }), 1)
  assert.equal(choose({ requested: 2 }), 2)
  assert.equal(choose({ requested: 4 }), null)
  assert.equal(choose({ requested: 4, lowerTrialQualified: true }), 4)
  assert.equal(choose({ requested: 4, lowerTrialQualified: true, permittedSlots: 2 }), 2)
  assert.equal(choose({ underPressure: true }), 1)
  for (const values of [
    { authorized: undefined }, { downstreamEnforced: false }, { nativeDownloaderVerified: false },
    { throttled: true }, { requested: 8 }, { permittedSlots: 0 }, { underPressure: undefined },
    { completeBaseline: false }, { completeBaseline: undefined }
  ]) assert.equal(choose(values), null)
  assert.equal(qualifyFragmentConcurrency(eligible), null)
})

test('Phase B qualification budget is bounded and release belongs to its attempt', () => {
  const pool = createFragmentBudget(6)
  const attempt = Symbol()
  const job = pool.reserve(1, attempt, 4)
  assert.ok(job)
  assert.equal(pool.reserve(1, attempt, 4), job)
  assert.equal(pool.reserve(1, Symbol(), 2), null)
  assert.equal(pool.reserve(2, Symbol(), 4), null)
  const other = pool.reserve(2, Symbol(), 2)
  assert.ok(other)
  assert.equal(pool.reserve(3, Symbol(), 1), null)
  assert.equal(pool.release({ ...job }), false)
  assert.equal(pool.release(job), true)
  const retry = pool.reserve(1, Symbol(), 2)
  assert.ok(retry)
  assert.equal(pool.release(job), false)
  assert.equal(pool.reserve(3, Symbol(), 1), null)
  assert.equal(pool.release(retry), true)
  assert.equal(pool.release(other), true)
  assert.throws(() => createFragmentBudget(9), RangeError)
})

test('Phase B qualification releases slots after success, rejection and cancellation', async () => {
  const pool = createFragmentBudget(1)
  const attempt = Symbol()
  assert.equal(await pool.withReservation(1, attempt, 1, async () => {
    assert.equal(await pool.withReservation(1, attempt, 1, () => assert.fail('duplicate launch')), null)
    assert.equal(pool.reserve(2, Symbol(), 1), null)
    return 'completed'
  }), 'completed')
  for (const label of ['prepare failed', 'launch failed', 'acquisition failed', 'cancelled']) {
    await assert.rejects(pool.withReservation(1, Symbol(), 1, async () => { throw Error(label) }),
      { message: label })
  }
  assert.equal(await pool.withReservation(2, Symbol(), 1, () => 'released'), 'released')
})

test('Phase B does not retry provider denial, rate limits or local failure as network loss', () => {
  const prep = { step: 'preparation' }
  for (const code of ['RATE_LIMITED', 'YOUTUBE_RATE_LIMITED', 'AUTH_REQUIRED', 'HTTP_FORBIDDEN',
    'DISK_FULL', 'FFMPEG_FAILED', 'EDITING_PLAN_INVALID', 'FORMAT_UNAVAILABLE', 'YT_DLP_NOT_FOUND']) {
    assert.equal(isTransientNetworkError(new DownloadError(code, 'Timed out reading a secondary diagnostic'), prep), false)
  }
  assert.equal(isTransientNetworkError({ message: 'HTTP Error 429; timed out' }, prep), false)
  assert.equal(isTransientNetworkError({ code: 'ENOSPC', message: 'timed out' }, prep), false)
  assert.equal(isTransientNetworkError({ code: 'ECONNRESET', message: 'connection lost' }, prep), true)
  assert.equal(isTransientNetworkError({ code: 'DNS_LOOKUP_FAILED' }, prep), true)
  assert.equal(isTransientNetworkError({ name: 'DownloadPausedError', message: 'connection timed out' }, prep), false)
})
