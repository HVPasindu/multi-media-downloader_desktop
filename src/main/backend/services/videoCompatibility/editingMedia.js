import { basename, dirname, isAbsolute, join } from 'node:path'
import { link, lstat, open, readdir, realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { DownloadError, DOWNLOAD_ERROR_CODES } from '../downloadErrorService.js'
import { assertNoJobOutputFileConflict, assertRealPathInsideDirectory } from '../downloadFileSafetyService.js'
import { getJobTemporaryWorkspacePath } from '../downloadCleanupService.js'
import { normalizeCodec } from './compatibleFormatSelector.js'
import { isEditingJob } from './videoDownloadMode.js'
import { createEditingProgress } from './editingProgress.js'

const AVC_PROFILES = new Set(['baseline', 'constrained baseline', 'main', 'high'])
const SDR_VALUES = new Set([
  '', 'unknown', 'unspecified', 'bt709', 'smpte170m', 'bt470bg', 'smpte240m', 'bt470m'
])
const LOCAL_MOV_ARGS = ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0']

function incompatible() {
  return new DownloadError(
    DOWNLOAD_ERROR_CODES.EDITING_PROFILE_UNAVAILABLE,
    'This file cannot meet the Editing & Playback profile at the selected quality. Try Original Quality.'
  )
}

export async function requireEditingExecutable(path, errorCode, message) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new DownloadError(errorCode, message)
  const info = await lstat(path).catch(() => null)
  if (!info?.isFile() || info.isSymbolicLink()) throw new DownloadError(errorCode, message)
  return path
}

export function inspectEditingStreams(data, height, width) {
  const video = data?.streams?.filter(
    (stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1
  ) ?? []
  const audio = data?.streams?.filter((stream) => stream.codec_type === 'audio') ?? []
  const picture = video[0]
  if (
    !String(data?.format?.format_name).split(',').includes('mp4') ||
    video.length !== 1 ||
    audio.length !== 1 ||
    !Number.isInteger(picture.width) || picture.width < 2 || picture.width % 2 !== 0 ||
    !Number.isInteger(picture.height) || picture.height < 2 || picture.height % 2 !== 0 ||
    picture.height !== height || (width && picture.width !== width) ||
    picture.pix_fmt !== 'yuv420p' ||
    !['progressive', 'unknown', undefined].includes(picture.field_order) ||
    (picture.tags?.rotate !== undefined && Number(picture.tags.rotate) !== 0) ||
    picture.side_data_list?.some((side) =>
      /display matrix|mastering display|content light|hdr|dovi/i.test(side.side_data_type)
    ) ||
    [picture.color_primaries, picture.color_transfer, picture.color_space]
      .some((value) => !SDR_VALUES.has(value ?? '')) ||
    !['tv', 'unknown', 'unspecified', undefined].includes(picture.color_range)
  ) {
    throw incompatible()
  }
  const videoCodec = normalizeCodec(picture.codec_name)
  const audioCodec = normalizeCodec(audio[0].codec_name)
  if (!['h264', 'hevc', 'av1', 'vp9', 'vp8'].includes(videoCodec) ||
      !['aac', 'opus', 'mp3'].includes(audioCodec)) {
    throw incompatible()
  }
  return {
    picture,
    audio: audio[0],
    copyVideo: videoCodec === 'h264' && AVC_PROFILES.has(picture.profile?.toLowerCase()),
    copyAudio: audioCodec === 'aac' && audio[0].profile === 'LC'
  }
}

export function verifyEditingOutput(data, height, width) {
  const streams = inspectEditingStreams(data, height, width)
  if (!streams.copyVideo || !streams.copyAudio) throw incompatible()
  return true
}

export function editingProbeArgs(filePath) {
  return [
    '-v', 'error', ...LOCAL_MOV_ARGS, '-show_streams', '-show_format', '-of', 'json', '-i', filePath
  ]
}

export function editingConversionArgs(source, output, streams, reportProgress = false) {
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-n',
    ...(reportProgress ? ['-nostats', '-stats_period', '0.5', '-progress', 'pipe:1'] : []),
    ...LOCAL_MOV_ARGS, '-threads', '4', '-noautorotate', '-i', source,
    '-map', '0:' + streams.picture.index, '-map', '0:' + streams.audio.index,
    ...(streams.copyVideo
      ? ['-c:v', 'copy']
      : ['-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p',
          '-fps_mode', 'passthrough', '-threads:v', '4']),
    ...(streams.copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '192k']),
    '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', '-f', 'mp4', output
  ]
}

export async function findEditingSource(workspace, jobId) {
  let entries
  try {
    const parent = await lstat(dirname(workspace))
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw incompatible()
    const folder = await lstat(workspace)
    if (!folder.isDirectory() || folder.isSymbolicLink()) throw incompatible()
    entries = await readdir(workspace)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const candidates = entries.filter((name) => name.endsWith(' [job-' + jobId + '].mp4'))
  if (candidates.length === 0) return null
  if (candidates.length !== 1) throw incompatible()
  const file = join(workspace, candidates[0])
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !info.size) throw incompatible()
  const resolved = await realpath(file)
  await assertRealPathInsideDirectory(resolved, workspace)
  if (basename(resolved) !== candidates[0]) throw incompatible()
  return { path: resolved, bytes: info.size }
}

export async function getRecoverableEditingSource(job, downloadPath) {
  if (!downloadPath || !isEditingJob(job)) return null
  const workspace = getJobTemporaryWorkspacePath(job.id, downloadPath)
  const source = await findEditingSource(workspace, job.id)
  if (source) await assertRealPathInsideDirectory(source.path, downloadPath)
  return source
}

export async function canResumeEditingLocally(job, downloadPath) {
  if (!downloadPath || !isEditingJob(job)) return false
  const output = await assertNoJobOutputFileConflict(downloadPath, job.id, {
    allowAdoption: true,
    expectedFormat: 'mp4',
    preserveConflicts: true
  })
  return Boolean(output || await getRecoverableEditingSource(job, downloadPath))
}

const sameContents = (a, b) => a.isFile() && b.isFile() && a.ino !== 0n &&
  a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.size > 0n &&
  a.birthtimeNs === b.birthtimeNs && a.mtimeNs === b.mtimeNs
const sameSnapshot = (a, b) => sameContents(a, b) && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink

export async function isVerifiedEditingPublication(verification, path, height, width) {
  if (!verification || path !== verification.path || height !== verification.height || width !== verification.width) {
    return false
  }
  const current = await lstat(path, { bigint: true }).catch(() => null)
  return Boolean(current && !current.isSymbolicLink() && sameSnapshot(verification.info, current))
}

export async function timeEditingStage(observer, stage, action) {
  if (!observer) return action()
  const started = performance.now()
  try {
    return await action()
  } finally {
    observer(stage, performance.now() - started)
  }
}

export async function convertEditingSource(
  { source, workspace, downloadPath, height, width },
  { probe, run, preflight, assertActive, onStage, onTiming }
) {
  await assertRealPathInsideDirectory(source.path, workspace)
  onStage?.('preparing')
  const input = await timeEditingStage(onTiming, 'source_probe', () => probe(source.path))
  const streams = inspectEditingStreams(input, height, width)
  await timeEditingStage(onTiming, 'disk_preflight', () => preflight(source.bytes))
  assertActive()

  const temporary = join(workspace, 'editing-' + randomUUID() + '.mp4')
  await assertRealPathInsideDirectory(temporary, downloadPath)
  const stage = !streams.copyVideo ? 'converting_video' : !streams.copyAudio ? 'converting_audio' : 'remuxing'
  onStage?.(stage)
  const onProgress = onStage && createEditingProgress(input.format.duration, (percent) => onStage(stage, percent))
  await timeEditingStage(onTiming, stage, () =>
    run(editingConversionArgs(source.path, temporary, streams, Boolean(onProgress)), onProgress))

  const info = await lstat(temporary, { bigint: true })
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size === 0n) throw incompatible()
  await assertRealPathInsideDirectory(temporary, workspace)
  const destination = join(downloadPath, basename(source.path))
  await assertRealPathInsideDirectory(destination, downloadPath)
  const handle = await open(temporary, 'r')
  try {
    const before = await handle.stat({ bigint: true })
    if (!sameSnapshot(info, before)) throw incompatible()
    onStage?.('verifying')
    await timeEditingStage(onTiming, 'output_probe', async () => {
      verifyEditingOutput(await probe(temporary), height, streams.picture.width)
    })
    if (!sameSnapshot(before, await lstat(temporary, { bigint: true }))) throw incompatible()
    onStage?.('saving')
    assertActive()
    // Publish a verified file in a single no-overwrite operation on the same volume.
    try {
      await timeEditingStage(onTiming, 'publication', () => link(temporary, destination))
    } catch (error) {
      if (error.code === 'EEXIST') throw error
      throw new DownloadError(DOWNLOAD_ERROR_CODES.EDITING_PUBLICATION_FAILED)
    }
    const after = await handle.stat({ bigint: true })
    const published = await lstat(destination, { bigint: true })
    if (!sameContents(before, after) || !sameSnapshot(after, published) || published.nlink !== 2n) {
      throw incompatible()
    }
    return {
      filePath: destination,
      width: streams.picture.width,
      verification: { path: destination, height, width: streams.picture.width, info: published }
    }
  } finally {
    await handle.close()
  }
}
