import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { isDirectEditingMp4 } from '../src/main/backend/coreModules/mediaProcessingOptimization/directEditingMp4.js'
import {
  editingEncoderTrialArgs, editingSoftwareFallback, readCompiledEditingEncoders, selectQualifiedEditingEncoder
} from '../src/main/backend/coreModules/mediaProcessingOptimization/encoderPolicy.js'
import { createEditingProgress } from '../src/main/backend/services/videoCompatibility/editingProgress.js'
import { editingThreadBudget } from '../src/main/backend/coreModules/resourceManagement/editingThreadBudget.js'
import {
  convertEditingSource, editingConversionArgs, findEditingSource, isVerifiedEditingPublication
} from '../src/main/backend/services/videoCompatibility/editingMedia.js'

const scopeName = process.env.APPLAN2_C3_WORKSPACE || 'STEP_0520_1_R4_PHASE_D_FAST_FINALIZING_TEST_WORKSPACE'
assert.match(scopeName, /^STEP_0520_1_R4_PHASE_D1?_[A-Z_]+_TEST_WORKSPACE$/)
const scope = resolve('dist-store', scopeName)

test('D CPU budget reserves headroom within the existing two-job queue without changing the codec policy', () => {
  const streams = { picture: { index: 0 }, audio: { index: 1 }, copyVideo: false, copyAudio: true }
  for (const [available, active, expected] of [[1, 1, 1], [2, 2, 1], [4, 2, 2], [6, 2, 3], [8, 2, 4], [4, 1, 4]]) {
    const budget = editingThreadBudget(available, active)
    assert.equal(budget, expected)
    const args = editingConversionArgs('source', 'output', streams, false, budget)
    assert.equal(args[args.indexOf('-threads') + 1], String(expected))
    assert.equal(args[args.indexOf('-threads:v') + 1], String(expected))
    assert.equal(args[args.indexOf('-preset') + 1], 'medium')
    assert.equal(args[args.indexOf('-crf') + 1], '19')
  }
})

test('D encoder registration is independent of runtime, profile, quality and performance qualification', () => {
  const lines = [
    ' V....D libx264              H.264 (software)',
    ' V..... h264_qsv             H.264 (Intel)',
    ' V....D h264_nvenc           H.264 (NVIDIA)',
    ' V....D h264_amf             H.264 (AMD)'
  ]
  const profile = { width: 1280, height: 720, frameRate: 24, codec: 'av1', pixelFormat: 'yuv420p' }
  const compiled = readCompiledEditingEncoders(lines.join('\n'))
  assert.equal(compiled.filter(x => x.compiled).length, 4)
  assert.equal(selectQualifiedEditingEncoder(compiled, profile, 'trusted-build-A'), 'libx264')
  for (const { name } of compiled.slice(1)) {
    const checked = { name, runtimeIdentity: 'trusted-build-A', profile, compiled: true,
      driverAvailable: true, deviceKnown: true, initialized: true, encoded: true,
      outputVerified: true, qualityVerified: true, performanceQualified: true, resourcesQualified: true }
    assert.equal(selectQualifiedEditingEncoder([checked], profile, 'trusted-build-A'), name)
    assert.equal(selectQualifiedEditingEncoder([checked], profile, 'trusted-build-B'), 'libx264')
    assert.equal(selectQualifiedEditingEncoder([checked], { ...profile, width: 2160 }, 'trusted-build-A'), 'libx264')
    for (const stage of ['encoded', 'qualityVerified', 'performanceQualified', 'resourcesQualified']) {
      assert.equal(selectQualifiedEditingEncoder([{ ...checked, [stage]: false }], profile, 'trusted-build-A'), 'libx264')
    }
    const args = editingEncoderTrialArgs(name)
    assert.deepEqual(args.slice(0, 2), ['-c:v', name])
    assert.equal(args.includes('-hwaccel'), false)
    assert.equal(editingSoftwareFallback(name, 'encoder_initialization', true), 'libx264')
    assert.equal(editingSoftwareFallback(name, 'gpu_memory_exhaustion', false), null)
    for (const error of ['cancelled', 'shutdown', 'disk_full', 'unsafe_path']) {
      assert.equal(editingSoftwareFallback(name, error, true), null)
    }
  }
  assert.equal(editingSoftwareFallback('libx264', 'encoder_runtime', true), null)
  assert.equal(editingEncoderTrialArgs('unknown'), null)
})

test('D conversion ETA requires advancing media timestamps and resets per attempt', () => {
  let clock = 0
  const samples = []
  const consume = createEditingProgress(20, (progress, eta) => samples.push({ progress, eta }), () => clock)
  consume('out_time_us=2000000')
  clock = 600
  consume('out_time_us=2000000')
  consume('out_time_us=4000000')
  clock = 1200
  consume('out_time_us=1000000')
  clock = 7000
  consume('out_time_us=6000000')
  clock = 7600
  consume('out_time_us=20000000')
  assert.deepEqual(samples, [
    { progress: 10, eta: null }, { progress: 20, eta: 5 },
    { progress: 30, eta: null }, { progress: 99, eta: null }
  ])
  const restart = createEditingProgress(20, (progress, eta) => samples.push({ progress, eta }), () => clock)
  restart('out_time_us=1000000')
  assert.deepEqual(samples.at(-1), { progress: 5, eta: null })
  createEditingProgress(null, () => assert.fail('Missing duration cannot provide ETA'))('out_time_us=8000000')
})

test('D direct publication requires local sample references, exact data extents and clean layout', async () => {
  assert.equal(await realpath(scope), scope)
  const folder = await mkdtemp(join(scope, 'mp4-policy-'))
  const inputs = join(scope, 'comparison', 'inputs')
  const sample = await readFile(join(inputs, 'clean-compatible.mp4'))
  assert.ok(sample.length < 256 * 1024)
  const streams = {
    copyVideo: true, copyAudio: true,
    picture: { nb_frames: '48' }, audio: { nb_frames: '88' }
  }
  const inspect = async (data, name, shape = {}) => {
    const path = join(folder, name)
    await writeFile(path, data, { flag: 'wx' })
    const file = await open(path, 'r')
    try {
      const input = { streams: [streams.picture, streams.audio],
        format: { size: data.length, duration: '2.0', ...shape } }
      return await isDirectEditingMp4(file, data.length, input, streams)
    } finally { await file.close() }
  }
  assert.equal(await inspect(sample, 'valid.mp4'), true)
  const chaptersOrTags = await readFile(join(inputs, 'normalization-required.mp4'))
  assert.equal(await inspect(chaptersOrTags, 'layout.mp4'), false)
  assert.equal(await inspect(sample, 'tags.mp4', { tags: { title: 'Metadata fixture' } }), false)
  const incomplete = sample.subarray(0, sample.length - 300)
  assert.equal(await inspect(incomplete, 'incomplete.mp4'), false)
  const external = Buffer.from(sample)
  const reference = external.indexOf('url ')
  assert.ok(reference > 0)
  external.writeUInt32BE(0, reference + 4)
  assert.equal(await inspect(external, 'nonlocal-reference.mp4'), false)
  const invalidOffset = Buffer.from(sample)
  const offsetTable = invalidOffset.indexOf('stco')
  assert.ok(offsetTable > 0)
  invalidOffset.writeUInt32BE(0, offsetTable + 12)
  assert.equal(await inspect(invalidOffset, 'outside-data.mp4'), false)
})

test('D direct publication binds verification to the source and never overwrites', async () => {
  assert.equal(await realpath(scope), scope)
  const fixture = join(scope, 'comparison', 'inputs', 'clean-compatible.mp4')
  for (const outcome of ['published', 'conflict', 'cancelled']) {
    const folder = await mkdtemp(join(scope, 'direct-publication-'))
    const workspace = join(folder, 'owned')
    await mkdir(workspace)
    const name = 'synthetic [job-1].mp4'
    const destination = join(folder, name)
    await copyFile(fixture, join(workspace, name), 1)
    if (outcome === 'conflict') await writeFile(destination, 'owner placeholder', { flag: 'wx' })
    const source = await findEditingSource(workspace, 1)
    let stage = 'preparing'
    let probes = 0
    const actual = convertEditingSource({ source, workspace, downloadPath: folder, height: 360, width: 640 }, {
      probe: async () => {
        probes++
        return {
          format: { format_name: 'mov,mp4', duration: '2.0', size: source.bytes },
          streams: [
            { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High', pix_fmt: 'yuv420p', width: 640, height: 360, nb_frames: '48' },
            { index: 1, codec_type: 'audio', codec_name: 'aac', profile: 'LC', nb_frames: '88' }
          ]
        }
      },
      run: async () => assert.fail('Compatible layout must not launch FFmpeg'),
      preflight: async (workingBytes) => assert.equal(workingBytes, 0),
      assertActive: () => {
        if (stage === 'saving' && outcome === 'cancelled') throw new Error('Synthetic cancellation')
      },
      onStage: (next) => { stage = next }
    })
    if (outcome === 'published') {
      const published = await actual
      assert.equal(await isVerifiedEditingPublication(published.verification, destination, 360, 640), true)
      assert.equal((await stat(source.path)).nlink, 2)
    } else if (outcome === 'conflict') {
      await assert.rejects(actual, { code: 'EEXIST' })
      assert.equal(await readFile(destination, 'utf8'), 'owner placeholder')
    } else {
      await assert.rejects(actual, /Synthetic cancellation/)
      await assert.rejects(stat(destination), { code: 'ENOENT' })
      assert.equal((await stat(source.path)).nlink, 1)
    }
    assert.equal(probes, 1)
  }
})
