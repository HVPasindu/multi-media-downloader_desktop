import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { copyFile, mkdir, mkdtemp, realpath, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  convertEditingSource, editingProbeArgs, findEditingSource, isVerifiedEditingPublication, verifyEditingOutput
} from '../src/main/backend/services/videoCompatibility/editingMedia.js'

const folderName = 'dist-store/STEP_0520_1_R3_PERFORMANCE_TEST_WORKSPACE'
const root = await realpath(process.cwd())
const fixtureRoot = resolve(root, folderName)
assert.equal((await realpath(fixtureRoot)).toLowerCase(), fixtureRoot.toLowerCase())
const workspace = await mkdtemp(join(fixtureRoot, 'publication-proof-'))
const staging = join(workspace, 'stage')
await mkdir(staging)
const name = 'av1-aac [job-27].mp4'
const input = join(fixtureRoot, 'av1-aac-stage', name)
assert.equal((await realpath(input)).toLowerCase(), input.toLowerCase())
await copyFile(input, join(staging, name), constants.COPYFILE_EXCL)

const invoke = (tool, args) => promisify(execFile)(join(root, 'resources/bin/win32-x64', tool + '.exe'), args, {
  cwd: workspace, windowsHide: true, timeout: 25000, maxBuffer: 512 * 1024
})
const probe = async (file) => JSON.parse((await invoke('ffprobe', editingProbeArgs(file))).stdout)

test('R3-PERF-011,013 and R3-PROG-003 real FFmpeg progress and identity-bound verification', async () => {
  const stages = []
  const source = await findEditingSource(staging, 27)
  const publication = await convertEditingSource({ source, workspace: staging, downloadPath: workspace,
    height: 360, width: 640 }, {
    probe, preflight: () => {}, assertActive: () => {},
    onStage: (stage, percent) => stages.push([stage, percent]),
    async run(args, reportProgress) {
      const { stdout } = await invoke('ffmpeg', [...args.slice(0, -1), '-fs', '12000000', args.at(-1)])
      for (const line of stdout.split(/\r?\n/)) reportProgress(line)
    }
  })
  assert.ok(stages.some(([stage, percent]) => stage === 'converting_video' && percent >= 0 && percent <= 99))
  const { filePath, verification } = publication
  assert.equal(await isVerifiedEditingPublication(verification, filePath, 360, 640), true)
  assert.equal(await isVerifiedEditingPublication(verification, filePath, 480, 640), false)
  const output = await probe(filePath)
  assert.equal(verifyEditingOutput(output, 360, 640), true)
  const inputVideo = (await probe(source.path)).streams.find((stream) => stream.codec_type === 'video')
  const outputVideo = output.streams.find((stream) => stream.codec_type === 'video')
  for (const field of ['avg_frame_rate', 'color_range', 'color_space', 'color_primaries', 'color_transfer']) {
    assert.equal(outputVideo[field], inputVideo[field], field)
  }
  await rename(filePath, join(workspace, 'published-original.mp4'))
  await copyFile(join(workspace, 'published-original.mp4'), filePath, constants.COPYFILE_EXCL)
  assert.equal(await isVerifiedEditingPublication(verification, filePath, 360, 640), false)
})
