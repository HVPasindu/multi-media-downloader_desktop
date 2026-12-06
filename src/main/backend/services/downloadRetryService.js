import { getDatabase } from '../config/database.js'
import { markDownloadJobFailed } from './downloadService.js'
import { enqueueDownloadJob } from './downloadQueueService.js'
import { findActiveDuplicateDownload } from './downloadDuplicateService.js'
import { validateMediaUrl, validateMediaUrlSyntax } from './mediaUrlSecurityService.js'
import { resolveValidatedDownloadPath } from './downloadPathService.js'
import { cleanupJobTemporaryFiles } from './downloadCleanupService.js'
import { withJobOperationLock } from './downloadJobOperationLock.js'
import { canResumeEditingLocally } from './videoCompatibility/editingMedia.js'
import { isEditingJob } from './videoCompatibility/videoDownloadMode.js'

// Track currently processing retry requests to prevent concurrent double-click requests
const retryRequestsInProgress = new Set()

// Track active retry jobs: Map(originalJobId => activeRetryJobId)
const activeRetryJobs = new Map()

export function clearRetryJobTracking() {
  retryRequestsInProgress.clear()
  activeRetryJobs.clear()
}

export async function retryDownloadJob(originalJobId, options = {}) {
  const enqueue = typeof options?.enqueue === 'function' ? options.enqueue : enqueueDownloadJob
  if (!Number.isSafeInteger(originalJobId) || originalJobId <= 0) {
    throw new Error('A valid Download Job ID is required')
  }

  return withJobOperationLock(originalJobId, async () => {
    // 1. Concurrency guard: check if a retry request for this originalJobId is currently in progress
    if (retryRequestsInProgress.has(originalJobId)) {
      return {
        outcome: 'retry_in_progress',
        message: 'A retry is already in progress for this job'
      }
    }

    // Synchronously reserve this originalJobId
    retryRequestsInProgress.add(originalJobId)

    try {
      const { DownloadJob, MediaItem } = getDatabase().models

      // 2. Check if a previously created retry for this job is still queued or downloading
      if (activeRetryJobs.has(originalJobId)) {
        const existingRetryJobId = activeRetryJobs.get(originalJobId)
        const existingRetryJob = await DownloadJob.findByPk(existingRetryJobId)

        if (existingRetryJob && ['queued', 'downloading'].includes(existingRetryJob.status)) {
          return {
            outcome: 'retry_in_progress',
            message: 'A retry is already in progress for this job'
          }
        }

        // If existing retry is finished (completed, failed, or cancelled), clear it
        activeRetryJobs.delete(originalJobId)
      }

      // 3. Find the original Download Job
      const originalJob = await DownloadJob.findByPk(originalJobId)

      if (!originalJob) {
        return {
          outcome: 'not_found',
          message: 'Download Job not found'
        }
      }

      // 4. Validate retry eligibility: only 'failed' or 'cancelled'
      const canRetry = ['failed', 'cancelled'].includes(originalJob.status)

      if (!canRetry) {
        return {
          outcome: 'not_retryable',
          status: originalJob.status,
          message: 'Only failed or cancelled downloads can be retried'
        }
      }

      // 5. Verify the related MediaItem exists
      const media = await MediaItem.findByPk(originalJob.media_id)

      if (!media || typeof media.source_url !== 'string' || !media.source_url.trim()) {
        return {
          outcome: 'media_missing',
          message: 'Related media item or source URL not found'
        }
      }

      const editingPath = isEditingJob(originalJob)
        ? await resolveValidatedDownloadPath(getDatabase().models.AppSetting)
        : null
      const localEditingWork = await canResumeEditingLocally(originalJob, editingPath)

      // A retained local source needs no DNS or network validation to run local FFmpeg.
      try {
        if (localEditingWork) validateMediaUrlSyntax(media.source_url)
        else await validateMediaUrl(media.source_url)
      } catch (urlError) {
        return {
          outcome: 'unsafe_url',
          message: urlError.userMessage || 'The media source URL failed security validation'
        }
      }

      // Check if an equivalent download is already active (queued or downloading)
      const activeDuplicate = await findActiveDuplicateDownload({
        sourceUrl: media.source_url,
        mediaItemId: originalJob.media_id,
        outputFormat: originalJob.output_format,
        quality: originalJob.quality,
        videoDownloadMode: originalJob.video_download_mode ?? undefined,
        audioBitrateKbps: originalJob.audio_bitrate_kbps
      })

      if (activeDuplicate) {
        activeRetryJobs.set(originalJobId, activeDuplicate.id)
        return {
          outcome: 'retry_in_progress',
          message: 'An equivalent download is already in progress'
        }
      }

      // Clean old partial fragments so retry restarts from 0% with clean workspace
      const cleanPath = editingPath || await resolveValidatedDownloadPath(getDatabase().models.AppSetting)
      if (!cleanPath) {
        return {
          outcome: 'cleanup_failed',
          message: 'Unable to resolve download folder path for retry cleanup'
        }
      }

      try {
        const cleanupResult = localEditingWork ? null : await cleanupJobTemporaryFiles(originalJob.id, cleanPath)
        if (!localEditingWork && cleanupResult?.success !== true) {
          return {
            outcome: 'cleanup_failed',
            message: cleanupResult?.error || 'Temporary file cleanup failed'
          }
        }
      } catch (cleanupErr) {
        return {
          outcome: 'cleanup_failed',
          message: cleanupErr.message || 'Temporary file cleanup failed'
        }
      }

      // 6. Update the original job from 'failed' or 'cancelled' to 'queued' and reset progress to 0
      const [updatedCount] = await DownloadJob.update(
        {
          status: 'queued',
          progress: localEditingWork ? 99 : 0,
          downloaded_bytes: localEditingWork ? originalJob.downloaded_bytes : 0,
          total_bytes: localEditingWork ? originalJob.total_bytes : null,
          total_bytes_is_estimate: localEditingWork && originalJob.total_bytes_is_estimate,
          transfer_checkpoint: localEditingWork ? originalJob.transfer_checkpoint : null,
          error_message: null
        },
        {
          where: {
            id: originalJob.id,
            status: ['failed', 'cancelled']
          }
        }
      )

      if (updatedCount !== 1) {
        return {
          outcome: 'retry_in_progress',
          message: 'Download job is no longer eligible for retry'
        }
      }

      // 7. Submit the original job to the queue
      try {
        enqueue(originalJob.id)
      } catch (queueError) {
        console.error(`Failed to enqueue retry job ${originalJob.id}:`, queueError)

        try {
          await markDownloadJobFailed(originalJob.id, queueError, 'queued')
        } catch (markError) {
          console.error(`Could not mark retry job ${originalJob.id} as failed:`, markError)
        }

        throw queueError
      }

      // 8. Associate original job with the active retry job
      activeRetryJobs.set(originalJobId, originalJob.id)

      return {
        outcome: 'created',
        originalJobId: originalJob.id,
        retryJobId: originalJob.id,
        status: 'queued',
        message: 'Download retry job queued successfully'
      }
    } finally {
      // Release the concurrency lock
      retryRequestsInProgress.delete(originalJobId)
    }
  })
}
