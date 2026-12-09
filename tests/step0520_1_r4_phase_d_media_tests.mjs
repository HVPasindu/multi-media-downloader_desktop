import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, open, realpath, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  convertEditingSource, editingProbeArgs, findEditingSource, verifyEditingOutput
} from '../src/main/backend/services/videoCompatibility/editingMedia.js'

const [phase, folder] = process.argv.slice(2)
assert.ok(['baseline', 'candidate'].includes(phase))
assert.match(folder, /^comparison(?:-\d+)?$/)
const scope = resolve('dist-store', 'STEP_0520_1_R4_PHASE_D_FAST_FINALIZING_TEST_WORKSPACE')
assert.equal(await realpath(scope), scope)
const base = join(scope, folder)
if (phase === 'baseline') await mkdir(base)
assert.equal(await realpath(base), base)
const inputs = join(base, 'inputs')
if (phase === 'baseline') await mkdir(inputs)
const runDir = join(base, phase)
await mkdir(runDir)
const bins = resolve('resources/bin/win32-x64')
const ffmpeg = join(bins, 'ffmpeg.exe')
const ffprobe = join(bins, 'ffprobe.exe')
for (const [binary, expected] of [
  [ffmpeg, '589e50b766d251afdf181dd664d40bd94407e200b019989fd7468c7d118a28d0'],
  [ffprobe, '02264dfa4f56baaa31e443ece8aa16d397f6b008200e7fd184d22b9009e75fd3']
]) {
  assert.equal(await realpath(binary), binary)
  const handle = await open(binary, 'r')
  const sha = createHash('sha256')
  try {
    for await (const data of handle.createReadStream({ autoClose: false })) sha.update(data)
  } finally { await handle.close() }
  assert.equal(sha.digest('hex'), expected)
}
const exec = promisify(execFile)
const invoke = (tool, args) => exec(tool, args, {
  cwd: runDir, windowsHide: true, timeout: 25000, maxBuffer: 1024 * 1024
})
const measureProbe = async (file) => JSON.parse((await invoke(ffprobe, editingProbeArgs(file))).stdout)
const packetHash = async (file, stream) => (await invoke(ffmpeg, [
  '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0',
  '-i', file, '-map', '0:' + stream + ':0', '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-'
])).stdout.trim()

const recipes = [
  { name: 'clean-compatible', video: 'libx264', audio: 'aac', layout: ['-fflags', '+bitexact', '-movflags', '+faststart'] },
  { name: 'normalization-required', video: 'libx264', audio: 'aac', layout: ['-metadata', 'title=Normalization fixture'] },
  { name: 'audio-only', video: 'libx264', audio: 'libopus', layout: [] },
  { name: 'video-only', video: 'libaom-av1', audio: 'aac', layout: [] },
  { name: 'video-and-audio', video: 'libvpx-vp9', audio: 'libopus', layout: [] }
]
const { copyFile } = await import('node:fs/promises')
const results = []
for (const recipe of recipes) {
  const { name, video, audio, layout } = recipe
  const inputPath = join(inputs, name + '.mp4')
  if (phase === 'baseline') {
    await invoke(ffmpeg, [
      '-nostdin', '-v', 'error', '-n', '-filter_threads', '1', '-f', 'lavfi',
      '-i', 'testsrc2=duration=2:size=640x360:rate=24', '-f', 'lavfi',
      '-i', 'sine=frequency=500:duration=2', '-c:v', video, '-threads:v', '2',
      '-pix_fmt', 'yuv420p', ...(['libaom-av1', 'libvpx-vp9'].includes(video) ? ['-cpu-used', '6'] : []),
      '-c:a', audio, ...layout, '-fs', '12000000', inputPath
    ])
  }
  const hashVideo = video === 'libx264' ? await packetHash(inputPath, 'v') : null
  const hashAudio = audio === 'aac' ? await packetHash(inputPath, 'a') : null
  for (let trial = 1; trial <= 3; trial++) {
    const destination = join(runDir, name + '-' + trial)
    const workspace = join(destination, 'owned')
    await mkdir(destination)
    await mkdir(workspace)
    await copyFile(inputPath, join(workspace, name + ' [job-1].mp4'), 1)
    const source = await findEditingSource(workspace, 1)
    const timings = {}
    const stages = []
    let probes = 0
    let ffmpegRuns = 0
    let argsUsed = []
    const start = performance.now()
    const output = await convertEditingSource({ source, workspace, downloadPath: destination, height: 360, width: 640 }, {
      probe: (file) => { probes++; return measureProbe(file) },
      preflight: async () => {},
      assertActive: () => {},
      onStage: (stage) => { if (stages.at(-1) !== stage) stages.push(stage) },
      onTiming: (stage, ms) => { timings[stage] = ms },
      run: async (args, onProgress) => {
        ffmpegRuns++
        argsUsed = args.slice(0, -1).filter(arg => arg !== source.path)
        const child = await invoke(ffmpeg, args)
        for (const line of child.stdout.split(/\r?\n/)) onProgress?.(line)
      }
    })
    const totalMs = performance.now() - start
    const final = await measureProbe(output.filePath)
    assert.ok(verifyEditingOutput(final, 360, 640))
    assert.ok(Math.abs(Number(final.format.duration) - 2) < 0.15)
    if (hashVideo) assert.equal(await packetHash(output.filePath, 'v'), hashVideo)
    if (hashAudio) assert.equal(await packetHash(output.filePath, 'a'), hashAudio)
    results.push({ name, trial, totalMs, timings, stages, probes, ffmpegRuns, args: argsUsed,
      sourceBytes: source.bytes, outputBytes: (await stat(output.filePath)).size })
  }
}
const observation = { phase, results }
await writeFile(join(runDir, 'measurements.json'), JSON.stringify(observation, null, 2), { flag: 'wx' })
console.log(JSON.stringify(observation))
