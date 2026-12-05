import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  convertEditingSource,
  editingProbeArgs,
  findEditingSource,
  inspectEditingStreams,
  verifyEditingOutput
} from '../src/main/backend/services/videoCompatibility/editingMedia.js'

const root = await realpath(process.cwd())
const fixtureRoot = join(root, 'dist-store', 'STEP_0520_1_CODEC_COMPATIBILITY_TEST_WORKSPACE')
const extended = process.argv[2] === '--extended'
const workspace = extended ? join(fixtureRoot, 'extended') : fixtureRoot
const parent = dirname(workspace)
const bin = join(root, 'resources', 'bin', 'win32-x64')
const ffmpeg = join(bin, 'ffmpeg.exe')
const ffprobe = join(bin, 'ffprobe.exe')
const exec = promisify(execFile)
const pathsEqual = (a, b) => a.toLowerCase() === b.toLowerCase()
assert.ok(pathsEqual(await realpath(parent), parent))
assert.equal((await lstat(parent)).isSymbolicLink(), false)
await mkdir(workspace)
assert.ok(pathsEqual(await realpath(workspace), workspace))

const invoke = (tool, args) => exec(tool, args, {
  cwd: workspace, windowsHide: true, timeout: 25000, maxBuffer: 512 * 1024
})
const probe = async (file) => JSON.parse((await invoke(ffprobe, editingProbeArgs(file))).stdout)
const limitedConversion = async (args) => {
  await invoke(ffmpeg, [...args.slice(0, -1), '-fs', '12000000', args.at(-1)])
}
const digest = async (file) =>
  createHash('sha256').update(await readFile(file)).digest('hex')
const streamHash = async (file, stream) => (await invoke(ffmpeg, [
  '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0',
  '-i', file, '-map', '0:' + stream + ':0', '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-'
])).stdout.trim()

function describe(data) {
  const video = data.streams.find((stream) => stream.codec_type === 'video')
  const audio = data.streams.find((stream) => stream.codec_type === 'audio')
  return {
    video: video?.codec_name, audio: audio?.codec_name, width: video?.width, height: video?.height,
    pixel: video?.pix_fmt, duration: data.format.duration, videoDuration: video?.duration,
    audioDuration: audio?.duration, primaries: video?.color_primaries ?? 'unspecified',
    transfer: video?.color_transfer ?? 'unspecified', matrix: video?.color_space ?? 'unspecified',
    range: video?.color_range ?? 'unspecified', bytes: Number(data.format.size)
  }
}

const sourceSettings = [
  ['026', 'compatible-avc', 'libx264', 'aac', [], 'h264', 'aac', true, true],
  ['027', 'av1-aac', 'libaom-av1', 'aac', ['-cpu-used', '7'], 'av1', 'aac', false, true],
  ['028', 'vp9-opus', 'libvpx-vp9', 'libopus', ['-cpu-used', '6'], 'vp9', 'opus', false, false],
  ['029', 'hevc-aac', 'libx265', 'aac', ['-x265-params', 'pools=none:frame-threads=2:log-level=error'], 'hevc', 'aac', false, true],
  ['030', 'avc-opus', 'libx264', 'libopus', [], 'h264', 'opus', true, false]
]

test('trusted FFmpeg and FFprobe versions and encoder support', async () => {
  const version = (await invoke(ffmpeg, ['-version'])).stdout.split('\n')[0]
  const probeVersion = (await invoke(ffprobe, ['-version'])).stdout.split('\n')[0]
  assert.match(version, /^ffmpeg version 9\.0\.2/)
  assert.match(probeVersion, /^ffprobe version 9\.0\.2/)
  const encoders = (await invoke(ffmpeg, ['-hide_banner', '-encoders'])).stdout
  for (const codec of ['libx264', 'libx265', 'libaom-av1', 'libvpx-vp9', 'aac', 'libopus']) {
    assert.match(encoders, new RegExp('\\s' + codec + '\\s'))
  }
  console.log(JSON.stringify({ version, probeVersion }))
})

for (const [id, name, encoder, audioEncoder, extra, videoCodec, audioCodec, copyVideo, copyAudio]
  of extended ? [] : sourceSettings) {
  test('CODEC-' + id + ' actual local conversion and verification', async () => {
    const idNumber = Number(id)
    const staging = join(workspace, name + '-stage')
    await mkdir(staging)
    const sourcePath = join(staging, name + ' [job-' + idNumber + '].mp4')
    await invoke(ffmpeg, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-filter_threads', '1',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1',
      '-c:v', encoder, '-threads:v', '2', '-pix_fmt', 'yuv420p', ...extra,
      '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-c:a', audioEncoder, '-b:a', '96k', '-fs', '12000000', sourcePath
    ])
    const source = await findEditingSource(staging, idNumber)
    assert.equal(resolve(source.path), sourcePath)
    const before = await digest(sourcePath)
    const inputProbe = await probe(sourcePath)
    const input = describe(inputProbe)
    assert.deepEqual([input.video, input.audio], [videoCodec, audioCodec])
    const decision = inspectEditingStreams(inputProbe, 360, 640)
    assert.deepEqual([decision.copyVideo, decision.copyAudio], [copyVideo, copyAudio])

    const execute = (run) => convertEditingSource(
      { source, workspace: staging, downloadPath: workspace, height: 360, width: 640 },
      { probe, run, preflight: () => {}, assertActive: () => {} }
    )
    if (id === '027') {
      await assert.rejects(() => execute(() => { throw Error('Injected conversion failure') }), /Injected/)
      assert.equal(await digest(sourcePath), before)
      await assert.rejects(() => lstat(join(workspace, basename(sourcePath))), { code: 'ENOENT' })
    }
    const result = await execute(limitedConversion)
    const outputProbe = await probe(result.filePath)
    assert.equal(verifyEditingOutput(outputProbe, 360, 640), true)
    const output = describe(outputProbe)
    assert.deepEqual([output.width, output.height], [input.width, input.height])
    assert.ok(Math.abs(Number(input.videoDuration) - Number(output.videoDuration)) < 0.08)
    assert.ok(Math.abs(Number(input.audioDuration) - Number(output.audioDuration)) < 0.08)
    assert.equal(output.primaries, input.primaries)
    assert.equal(output.transfer, input.transfer)
    assert.equal(output.matrix, input.matrix)
    if (copyVideo) assert.equal(await streamHash(result.filePath, 'v'), await streamHash(sourcePath, 'v'))
    if (copyAudio) assert.equal(await streamHash(result.filePath, 'a'), await streamHash(sourcePath, 'a'))
    assert.equal(await digest(sourcePath), before)
    if (id === '026') {
      const firstOutput = await digest(result.filePath)
      await assert.rejects(() => execute(limitedConversion), { code: 'EEXIST' })
      assert.equal(await digest(result.filePath), firstOutput)
    }
    console.log(JSON.stringify({ id, fixture: basename(result.filePath), input, output, copyVideo, copyAudio }))
  })
}

if (extended) {
  test('CODEC-031 local separate-stream mux and implemented editing verification', async () => {
    const source = join(fixtureRoot, 'compatible-avc [job-26].mp4')
    assert.ok(pathsEqual(await realpath(source), source))
    const video = join(workspace, 'video-only.mp4')
    const audio = join(workspace, 'audio-only.m4a')
    const input = (file) => ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-i', file]
    const run = (args) => invoke(ffmpeg, ['-v', 'error', '-n', '-nostdin', ...args])
    await run([...input(source), '-map', '0:v:0', '-c', 'copy', video])
    await run([...input(source), '-map', '0:a:0', '-c', 'copy', audio])
    const staging = join(workspace, 'merge-stage')
    await mkdir(staging)
    const merged = join(staging, 'separate-streams [job-31].mp4')
    await run([...input(video), ...input(audio), '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', merged])
    const jobSource = await findEditingSource(staging, 31)
    assert.equal(jobSource.path, merged)
    const result = await convertEditingSource(
      { source: jobSource, workspace: staging, downloadPath: workspace, height: 360, width: 640 },
      { probe, run: limitedConversion, preflight: () => {}, assertActive: () => {} }
    )
    assert.equal(await streamHash(result.filePath, 'v'), await streamHash(video, 'v'))
    assert.equal(await streamHash(result.filePath, 'a'), await streamHash(audio, 'a'))
    console.log(JSON.stringify({
      id: '031', fixture: basename(result.filePath), input: describe(await probe(merged)),
      output: describe(await probe(result.filePath)), copyVideo: true, copyAudio: true
    }))
  })

  test('CODEC-046 actual FFprobe rejects corrupt input', async () => {
    const malformed = join(workspace, 'corrupt-fixture.mp4')
    await writeFile(malformed, 'synthetic non-media fixture', { flag: 'wx' })
    await assert.rejects(() => probe(malformed), (error) => error.code === 1)
  })
}

test('retained test artifacts stay within the aggregate bound', async () => {
  let bytes = 0
  async function measure(folder) {
    for (const path of await readdir(folder, { withFileTypes: true })) {
      assert.equal(path.isSymbolicLink(), false)
      const item = join(folder, path.name)
      if (path.isDirectory()) await measure(item)
      else {
        assert.equal(path.isFile(), true)
        bytes += (await lstat(item)).size
      }
    }
  }
  await measure(workspace)
  assert.ok(bytes < 250_000_000)
  console.log(JSON.stringify({ bytes }))
})
