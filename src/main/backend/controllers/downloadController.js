import {
  createDownloadJob,
  getEditingProcessing,
  listActiveDownloadProgress,
  markDownloadJobFailed,
  SUPPORTED_MP3_BITRATES
} from '../services/downloadService.js'
import { getRetainedTransfer } from '../coreModules/liveProgress/transferContinuity.js'

export function getActiveDownloadProgressController(_req, res) {
  return res.status(200).json({ success: true, data: listActiveDownloadProgress() })
}

import {
  listDownloadHistory,
  validateHistoryFilters,
  getDownloadHistoryDetails,
  deleteDownloadHistoryRecord,
  clearDownloadHistory,
  getDownloadSummary
} from '../services/downloadHistoryService.js'

import {
  enqueueDownloadJob,
  cancelDownloadJob,
  pauseDownloadJob,
  resumeDownloadJob
} from '../services/downloadQueueService.js'

import { retryDownloadJob } from '../services/downloadRetryService.js'

import {
  buildDownloadRequestIdentity,
  findActiveDuplicateDownload,
  withDownloadCreationGuard
} from '../services/downloadDuplicateService.js'

import { getDatabase } from '../config/database.js'
import { analyzeMedia } from '../services/mediaAnalyzerService.js'
import { validateMediaUrl } from '../services/mediaUrlSecurityService.js'
import { normalizeVideoDownloadMode } from '../services/videoCompatibility/videoDownloadMode.js'
import { selectEditingFormat } from '../services/videoCompatibility/compatibleFormatSelector.js'

function readVideoMode(outputFormat, mode, res) {
  try {
    return { mode: normalizeVideoDownloadMode(outputFormat, mode) }
  } catch (error) {
    return { errorResponse: res.status(400).json({ success: false, message: error.message }) }
  }
}

function withTransferPresentation(job) {
  const processing = getEditingProcessing(job)
  const retainedTransfer = getRetainedTransfer(job)
  if (!processing && !retainedTransfer) return job
  return { ...job, ...(processing ? { processing } : {}), ...(retainedTransfer ? { retainedTransfer } : {}) }
}

export async function createDownloadJobController(req, res, next) {
  const requestAt = performance.now()
  try {
    const { mediaItemId, outputFormat, quality, audioBitrateKbps } = req.body ?? {}
    const videoMode = readVideoMode(outputFormat, req.body?.videoDownloadMode, res)
    if ('errorResponse' in videoMode) return videoMode.errorResponse
    const videoDownloadMode = videoMode.mode

    // Validate the incoming request
    const invalidMediaId = !Number.isInteger(mediaItemId) || mediaItemId <= 0

    const invalidFormat = !['mp4', 'mp3'].includes(outputFormat)

    const invalidQuality =
      outputFormat === 'mp4' && (typeof quality !== 'string' || !/^\d+p$/.test(quality))

    const invalidBitrate =
      outputFormat === 'mp3' && !SUPPORTED_MP3_BITRATES.includes(audioBitrateKbps)

    if (invalidMediaId || invalidFormat || invalidQuality || invalidBitrate) {
      return res.status(400).json({
        success: false,
        message: 'Invalid download job details'
      })
    }

    const MediaItem = getDatabase().models.MediaItem

    const media = await MediaItem.findByPk(mediaItemId)

    if (!media) {
      return res.status(404).json({
        success: false,
        message: 'Media Item not found'
      })
    }

    if (typeof media.source_url !== 'string' || !media.source_url.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Media source URL is missing'
      })
    }

    // Check for existing active duplicate ('queued', 'downloading', or 'interrupted')
    // before external network validation/analysis so interrupted jobs are recognized even if offline
    const initialDuplicate = await findActiveDuplicateDownload({
      sourceUrl: media.source_url,
      mediaItemId,
      outputFormat,
      quality: outputFormat === 'mp4' ? quality : null,
      videoDownloadMode,
      audioBitrateKbps: outputFormat === 'mp3' ? audioBitrateKbps : null
    })

    if (initialDuplicate) {
      return res.status(200).json({
        success: true,
        data: initialDuplicate.toJSON(),
        duplicate: true,
        message: 'An equivalent download is already queued or running'
      })
    }

    // Step 04.40 - Revalidate stored media source URL before scheduling download
    try {
      await validateMediaUrl(media.source_url)
    } catch (urlError) {
      return res.status(400).json({
        success: false,
        message: urlError.userMessage || 'Media source URL is invalid or unsafe'
      })
    }

    // Validate the requested MP4 quality before creating a job
    if (outputFormat === 'mp4') {
      // Reuse the existing analyzer
      const analysis = await analyzeMedia(media.source_url)

      // Derive verified MP4 qualities strictly from verified MP4 formats (never generic videoQualities)
      let availableQualities = []
      if (
        Array.isArray(analysis?.availableFormats?.mp4Qualities) &&
        analysis.availableFormats.mp4Qualities.length > 0
      ) {
        availableQualities = analysis.availableFormats.mp4Qualities
      } else if (
        Array.isArray(analysis?.availableFormats?.mp4Formats) &&
        analysis.availableFormats.mp4Formats.length > 0
      ) {
        availableQualities = [
          ...new Set(
            analysis.availableFormats.mp4Formats
              .map((format) => {
                if (typeof format?.quality === 'string' && format.quality.trim()) {
                  return format.quality.trim()
                }
                if (Number.isInteger(format?.height) && format.height > 0) {
                  return `${format.height}p`
                }
                return null
              })
              .filter(Boolean)
          )
        ]
      }

      // Reject unavailable video resolutions or media without verified MP4 streams
      if (videoDownloadMode !== 'editing' && !availableQualities.includes(quality)) {
        return res.status(400).json({
          success: false,
          message:
            availableQualities.length > 0
              ? `Requested video quality ${quality} is not available`
              : 'No verified MP4 formats are available for this media',
          availableQualities
        })
      }
      if (videoDownloadMode === 'editing') {
        try {
          selectEditingFormat(analysis.availableFormats, quality)
        } catch (error) {
          if (error.code !== 'FORMAT_UNAVAILABLE') throw error
          return res.status(400).json({ success: false, code: error.code, message: error.message })
        }
      }
    }

    // Build unique request identity for duplicate synchronization
    const requestIdentity = buildDownloadRequestIdentity({
      sourceUrl: media.source_url,
      outputFormat,
      quality,
      videoDownloadMode,
      audioBitrateKbps
    })

    // Guard against simultaneous creation races and check for active duplicate jobs
    const { job, duplicate } = await withDownloadCreationGuard(requestIdentity, async () => {
      // Check if an equivalent download is already active (queued or downloading)
      const activeDuplicate = await findActiveDuplicateDownload({
        sourceUrl: media.source_url,
        mediaItemId,
        outputFormat,
        quality,
        videoDownloadMode,
        audioBitrateKbps
      })

      if (activeDuplicate) {
        return {
          job: activeDuplicate,
          duplicate: true
        }
      }

      // Create the new download job in SQLite
      const newJob = await createDownloadJob({
        mediaItemId,
        outputFormat,
        quality,
        videoDownloadMode,
        audioBitrateKbps
      })

      // Add the new download job to the managed queue
      try {
        enqueueDownloadJob(newJob.id, requestAt)
      } catch (enqueueError) {
        try {
          await markDownloadJobFailed(newJob.id, enqueueError, 'queued')
        } catch (markError) {
          console.error(`Could not mark job ${newJob.id} as failed:`, markError)
        }
        throw enqueueError
      }

      return {
        job: newJob,
        duplicate: false
      }
    })

    // Return existing active job details if request is an active duplicate
    if (duplicate) {
      return res.status(200).json({
        success: true,
        data: job.toJSON(),
        duplicate: true,
        message: 'An equivalent download is already queued or running'
      })
    }

    // Return 201 Created for a genuinely new download job
    return res.status(201).json({
      success: true,
      data: job.toJSON()
    })
  } catch (error) {
    if (error.message === 'Media Item not found') {
      return res.status(404).json({
        success: false,
        message: 'Media Item not found'
      })
    }

    next(error)
  }
}

/**
 * Read-only duplicate check endpoint (POST /api/downloads/check-duplicate).
 * Allows the frontend to check whether the currently selected media configuration
 * already has an active download ('queued', 'downloading', or 'interrupted').
 *
 * Never creates a DownloadJob, never enqueues a download, never alters job statuses,
 * and does not perform external network analysis.
 */
export async function checkDownloadDuplicateController(req, res, next) {
  try {
    const { mediaItemId, outputFormat, quality, audioBitrateKbps } = req.body ?? {}
    const videoMode = readVideoMode(outputFormat, req.body?.videoDownloadMode, res)
    if ('errorResponse' in videoMode) return videoMode.errorResponse

    // 1. Validate mediaItemId
    if (!Number.isInteger(mediaItemId) || mediaItemId <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid download job details'
      })
    }

    // 2. Validate outputFormat
    if (!['mp4', 'mp3'].includes(outputFormat)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid download job details'
      })
    }

    // 3. Validate MP4 quality or MP3 bitrate
    if (outputFormat === 'mp4') {
      if (typeof quality !== 'string' || !/^\d+p$/.test(quality)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid download job details'
        })
      }
    } else if (outputFormat === 'mp3') {
      if (!SUPPORTED_MP3_BITRATES.includes(audioBitrateKbps)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid download job details'
        })
      }
    }

    // 4. Retrieve existing MediaItem
    const MediaItem = getDatabase().models.MediaItem
    const media = await MediaItem.findByPk(mediaItemId)

    if (!media) {
      return res.status(404).json({
        success: false,
        message: 'Media Item not found'
      })
    }

    // 5. Check for active duplicate ('queued', 'downloading', or 'interrupted')
    const activeDuplicate = await findActiveDuplicateDownload({
      sourceUrl: media.source_url,
      mediaItemId,
      outputFormat,
      quality: outputFormat === 'mp4' ? quality : null,
      videoDownloadMode: videoMode.mode,
      audioBitrateKbps: outputFormat === 'mp3' ? audioBitrateKbps : null
    })

    if (activeDuplicate) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        data: {
          id: activeDuplicate.id,
          status: activeDuplicate.status,
          output_format: activeDuplicate.output_format,
          quality: activeDuplicate.quality,
          ...(outputFormat === 'mp4' ? { video_download_mode: videoMode.mode } : {}),
          audio_bitrate_kbps: activeDuplicate.audio_bitrate_kbps
        }
      })
    }

    return res.status(200).json({
      success: true,
      duplicate: false,
      data: null
    })
  } catch (error) {
    next(error)
  }
}

export async function getDownloadJobController(req, res, next) {
  try {
    // 1. Get the Download Job ID from the URL
    const rawJobId = req.params.id

    // 2. Validate the ID
    if (typeof rawJobId !== 'string' || !/^[1-9]\d*$/.test(rawJobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    const jobId = Number(rawJobId)

    if (!Number.isSafeInteger(jobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    // 3. Get job and file details from SQLite with file availability information
    const details = await getDownloadHistoryDetails(jobId)

    // 4. Return 404 if the job does not exist
    if (!details) {
      return res.status(404).json({
        success: false,
        message: 'Download Job not found'
      })
    }

    // 5. Return the download details
    return res.status(200).json({
      success: true,
      data: { ...details, job: withTransferPresentation(details.job) }
    })
  } catch (error) {
    next(error)
  }
}

export async function cancelDownloadJobController(req, res, next) {
  try {
    // 1. Get the Download Job ID from the URL
    const rawJobId = req.params.id

    // 2. Validate the ID
    if (typeof rawJobId !== 'string' || !/^[1-9]\d*$/.test(rawJobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    const jobId = Number(rawJobId)

    if (!Number.isSafeInteger(jobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    // 3. Orchestrate cancellation
    const result = await cancelDownloadJob(jobId)

    // 4. Handle results based on outcome
    if (result.outcome === 'not_found') {
      return res.status(404).json({
        success: false,
        message: 'Download Job not found'
      })
    }

    if (result.outcome === 'conflict') {
      return res.status(409).json({
        success: false,
        message: result.message || 'This download job cannot be cancelled',
        status: result.status
      })
    }

    if (result.outcome === 'cleanup_failed') {
      return res.status(500).json({
        success: false,
        message: result.message || 'Failed to clean partial files during cancellation',
        status: result.status
      })
    }

    if (result.outcome === 'cancellation_requested') {
      return res.status(202).json({
        success: true,
        data: {
          id: jobId,
          status: 'cancellation_requested',
          message: 'Download cancellation is in progress'
        }
      })
    }

    if (result.outcome === 'already_cancelled') {
      return res.status(200).json({
        success: true,
        data: {
          id: jobId,
          status: 'cancelled',
          message: result.message || 'Download is already cancelled'
        }
      })
    }

    // Default success: 200 OK with cancelled status
    return res.status(200).json({
      success: true,
      data: {
        id: jobId,
        status: 'cancelled',
        message: result.message || 'Download cancelled successfully'
      }
    })
  } catch (error) {
    next(error)
  }
}

export async function pauseDownloadJobController(req, res, next) {
  try {
    const rawJobId = req.params.id

    if (typeof rawJobId !== 'string' || !/^[1-9]\d*$/.test(rawJobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    const jobId = Number(rawJobId)

    if (!Number.isSafeInteger(jobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    const result = await pauseDownloadJob(jobId)

    if (result.outcome === 'not_found') {
      return res.status(404).json({
        success: false,
        message: 'Download Job not found'
      })
    }

    if (result.outcome === 'conflict') {
      return res.status(409).json({
        success: false,
        message: result.message || 'This download job cannot be paused',
        status: result.status
      })
    }

    if (result.outcome === 'interruption_failed') {
      return res.status(500).json({
        success: false,
        message: result.message || 'Failed to pause download process',
        status: result.status || 'downloading'
      })
    }

    if (result.outcome === 'pause_pending') {
      return res.status(202).json({
        success: true,
        data: {
          id: jobId,
          status: 'pause_pending',
          message: result.message || 'Download pause is in progress'
        }
      })
    }

    if (result.outcome === 'already_paused') {
      return res.status(200).json({
        success: true,
        data: {
          id: jobId,
          status: 'paused',
          message: result.message || 'Download is already paused'
        }
      })
    }

    if (result.outcome === 'already_finishing') {
      return res.status(200).json({
        success: true,
        data: {
          id: jobId,
          status: 'already_finishing',
          message:
            result.message ||
            'Download is finishing — it will complete momentarily and cannot be paused now'
        }
      })
    }

    return res.status(200).json({
      success: true,
      data: {
        id: jobId,
        status: 'paused',
        message: result.message || 'Download paused successfully'
      }
    })
  } catch (error) {
    next(error)
  }
}

export async function resumeDownloadJobController(req, res, next) {
  try {
    const rawJobId = req.params.id

    if (typeof rawJobId !== 'string' || !/^[1-9]\d*$/.test(rawJobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    const jobId = Number(rawJobId)

    if (!Number.isSafeInteger(jobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    const result = await resumeDownloadJob(jobId)

    if (result.outcome === 'not_found') {
      return res.status(404).json({
        success: false,
        message: 'Download Job not found'
      })
    }

    if (result.outcome === 'conflict') {
      return res.status(409).json({
        success: false,
        message: result.message || 'This download job cannot be resumed',
        status: result.status
      })
    }

    if (result.outcome === 'checkpoint_invalid') {
      return res.status(409).json({
        success: false,
        message:
          result.message ||
          'Cannot resume: saved partial download checkpoint is missing or invalid',
        status: 'paused'
      })
    }

    if (result.outcome === 'already_running') {
      return res.status(200).json({
        success: true,
        data: {
          id: jobId,
          status: 'downloading',
          message: result.message || 'Download is already running'
        }
      })
    }

    if (result.outcome === 'already_queued') {
      return res.status(200).json({
        success: true,
        data: {
          id: jobId,
          status: 'queued',
          message: result.message || 'Download is already queued'
        }
      })
    }

    if (result.outcome === 'interrupted') {
      return res.status(200).json({
        success: true,
        data: {
          id: jobId,
          status: 'interrupted',
          message:
            result.message ||
            'Internet connection unavailable. Job will resume once connection is restored.'
        }
      })
    }

    return res.status(200).json({
      success: true,
      data: {
        id: jobId,
        status: 'queued',
        message: result.message || 'Download resumed successfully'
      }
    })
  } catch (error) {
    next(error)
  }
}

export async function retryDownloadJobController(req, res, next) {
  try {
    // 1. Get the Download Job ID from the URL
    const rawJobId = req.params.id

    // 2. Validate the ID
    if (typeof rawJobId !== 'string' || !/^[1-9]\d*$/.test(rawJobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    const originalJobId = Number(rawJobId)

    if (!Number.isSafeInteger(originalJobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    // 3. Orchestrate retry
    const result = await retryDownloadJob(originalJobId)

    // 4. Handle results based on outcome
    if (result.outcome === 'not_found') {
      return res.status(404).json({
        success: false,
        message: 'Download Job not found'
      })
    }

    if (result.outcome === 'not_retryable') {
      return res.status(409).json({
        success: false,
        message: result.message || 'Only failed or cancelled downloads can be retried',
        status: result.status
      })
    }

    if (result.outcome === 'retry_in_progress') {
      return res.status(409).json({
        success: false,
        message: result.message || 'A retry is already in progress for this job'
      })
    }

    if (result.outcome === 'media_missing') {
      return res.status(404).json({
        success: false,
        message: result.message || 'Related media item or source URL not found'
      })
    }

    if (result.outcome === 'unsafe_url') {
      return res.status(400).json({
        success: false,
        message: result.message || 'Media source URL failed security validation'
      })
    }

    if (result.outcome === 'cleanup_failed') {
      return res.status(500).json({
        success: false,
        message: result.message || 'Failed to clean partial files before retry'
      })
    }

    // Default success: 201 Created
    return res.status(201).json({
      success: true,
      data: {
        originalJobId: result.originalJobId,
        retryJobId: result.retryJobId,
        status: result.status,
        message: result.message || 'Download retry job created successfully'
      }
    })
  } catch (error) {
    next(error)
  }
}

export async function listDownloadJobsController(req, res, next) {
  try {
    // 1. Validate query filter parameters
    const filterValidation = validateHistoryFilters(req.query)

    if (!filterValidation.isValid) {
      return res.status(400).json({
        success: false,
        message: 'Invalid history filter parameters',
        errors: filterValidation.errors
      })
    }

    // 2. Query filtered and paginated download history
    const { jobs, pagination } = await listDownloadHistory(filterValidation.normalized)

    // 3. Return the download history preserving data array shape
    return res.status(200).json({
      success: true,
      data: jobs.map(withTransferPresentation),
      pagination
    })
  } catch (error) {
    // 4. Forward unexpected errors to Express
    next(error)
  }
}

export async function deleteDownloadHistoryController(req, res, next) {
  try {
    // 1. Validate incoming Download Job ID parameter
    const rawJobId = req.params.id

    if (typeof rawJobId !== 'string' || !/^[1-9]\d*$/.test(rawJobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    const jobId = Number(rawJobId)

    if (!Number.isSafeInteger(jobId)) {
      return res.status(400).json({
        success: false,
        message: 'A valid Download Job ID is required'
      })
    }

    // 2. Delete history record safely in SQLite
    const result = await deleteDownloadHistoryRecord(jobId)

    if (result.outcome === 'not_found') {
      return res.status(404).json({
        success: false,
        message: 'Download Job not found'
      })
    }

    if (result.outcome === 'conflict') {
      return res.status(409).json({
        success: false,
        message: result.message || 'Cannot delete active download history',
        status: result.status
      })
    }

    return res.status(200).json({
      success: true,
      data: {
        id: jobId,
        deleted: true,
        physicalFileDeleted: false
      },
      message: 'Download history record deleted'
    })
  } catch (error) {
    next(error)
  }
}

export async function clearDownloadHistoryController(req, res, next) {
  try {
    const { confirm, statuses } = req.body ?? {}

    // 1. Require explicit confirmation
    if (confirm !== true) {
      return res.status(400).json({
        success: false,
        message: 'Explicit confirmation (confirm: true) is required to clear download history'
      })
    }

    // 2. Require non-empty array of statuses
    if (!Array.isArray(statuses) || statuses.length === 0) {
      return res.status(400).json({
        success: false,
        message:
          'Statuses must be a non-empty array containing allowed terminal statuses: completed, failed, cancelled'
      })
    }

    // 3. Clear selected terminal statuses safely
    const result = await clearDownloadHistory({ confirm, statuses })

    return res.status(200).json({
      success: true,
      data: {
        deletedJobs: result.deletedJobs,
        physicalFilesDeleted: 0
      },
      message: 'Selected download history records cleared'
    })
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({
        success: false,
        message: error.message
      })
    }
    next(error)
  }
}

export async function getDownloadSummaryController(req, res, next) {
  try {
    const summary = await getDownloadSummary()
    return res.status(200).json({
      success: true,
      data: summary
    })
  } catch (error) {
    next(error)
  }
}
