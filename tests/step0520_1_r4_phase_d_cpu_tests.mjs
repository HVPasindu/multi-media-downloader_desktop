import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, realpath, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { editingProbeArgs, verifyEditingOutput } from '../src/main/backend/services/videoCompatibility/editingMedia.js'
import { editingSoftwareArgs } from '../src/main/backend/coreModules/mediaProcessingOptimization/encoderPolicy.js'

const scope = resolve('dist-store', 'STEP_0520_1_R4_PHASE_D_FAST_FINALIZING_TEST_WORKSPACE')
assert.equal(await realpath(scope), scope)
const directory = await mkdtemp(join(scope, 'cpu-presets-'))
const tools = {}
for (const [name, expected] of [
  ['ffmpeg', '589e50b766d251afdf181dd664d40bd94407e200b019989fd7468c7d118a28d0'],
  ['ffprobe', '02264dfa4f56baaa31e443ece8aa16d397f6b008200e7fd184d22b9009e75fd3']
]) {
  const file = resolve('resources/bin/win32-x64', name + '.exe')
  assert.equal(await realpath(file), file)
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  assert.equal(hash.digest('hex'), expected)
  tools[name] = file
}
const exec = promisify(execFile)
const run = (tool, args) => exec(tools[tool], args, {
  windowsHide: true, cwd: directory, timeout: 25000, maxBuffer: 1024 * 1024
})
const source = join(directory, 'source.mp4')
await run('ffmpeg', [
  '-nostdin', '-n', '-v', 'error', '-filter_threads', '1', '-f', 'lavfi',
  '-i', 'testsrc2=duration=4:size=1280x720:rate=24', '-f', 'lavfi',
  '-i', 'sine=frequency=500:duration=4', '-c:v', 'libx264', '-preset', 'fast',
  '-crf', '12', '-threads:v', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-fs', '12000000', source
])
const measurements = []
for (let trial = 1; trial <= 3; trial++) {
  for (const preset of ['medium', 'fast', 'faster', 'veryfast']) {
    const output = join(directory, preset + '-' + trial + '.mp4')
    const profile = editingSoftwareArgs()
    profile[profile.indexOf('-preset') + 1] = preset
    const start = performance.now()
    const encoding = await run('ffmpeg', [
      '-nostdin', '-n', '-hide_banner', '-nostats', '-benchmark', '-filter_threads', '1',
      '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-threads', '4',
      '-noautorotate', '-i', source, '-map', '0:v:0', '-map', '0:a:0', ...profile,
      '-c:a', 'copy', '-map_metadata', '-1', '-map_chapters', '-1',
      '-movflags', '+faststart', '-fs', '12000000', output
    ])
    const wallMs = performance.now() - start
    const probe = JSON.parse((await run('ffprobe', editingProbeArgs(output))).stdout)
    verifyEditingOutput(probe, 720, 1280)
    assert.equal(probe.streams[0].nb_frames, '96')
    assert.ok(Math.abs(Number(probe.format.duration) - 4) < 0.15)
    const metric = await run('ffmpeg', [
      '-nostdin', '-hide_banner', '-nostats', '-filter_complex_threads', '1',
      '-protocol_whitelist', 'file', '-threads', '2', '-i', source,
      '-protocol_whitelist', 'file', '-threads', '2', '-i', output,
      '-lavfi', '[0:v][1:v]ssim', '-an', '-f', 'null', '-'
    ])
    const ssim = Number(/All:([\d.]+)/.exec(metric.stderr)?.[1])
    assert.ok(Number.isFinite(ssim))
    measurements.push({ preset, trial, wallMs, ssim, bytes: (await stat(output)).size,
      nativeMetrics: encoding.stderr.split(/\r?\n/).filter(line => line.startsWith('bench:')) })
  }
}
await writeFile(join(directory, 'measurements.json'), JSON.stringify(measurements, null, 2), { flag: 'wx' })
console.log(JSON.stringify(measurements))
