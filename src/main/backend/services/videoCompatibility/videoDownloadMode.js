export function normalizeVideoDownloadMode(outputFormat, mode) {
  if (outputFormat !== 'mp4') return null
  if (mode === undefined || mode === 'original') return 'original'
  if (mode === 'editing') return 'editing'
  throw new TypeError('Video download mode must be editing or original.')
}

export function isEditingJob(job) {
  return job.output_format === 'mp4' && job.video_download_mode === 'editing'
}
