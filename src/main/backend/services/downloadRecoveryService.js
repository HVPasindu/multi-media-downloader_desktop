import { Op } from 'sequelize'
import { getDatabase } from '../config/database.js'
import { resolveValidatedDownloadPath } from './downloadPathService.js'
import {
  cleanupJobTemporaryFiles,
  verifyJobPartialDownload,
  isPartialDownloadResumable
} from './downloadCleanupService.js'
import { enqueueDownloadJob, getQueueStatus } from './downloadQueueService.js'
import { checkNetworkConnectivity } from './networkRecoveryService.js'
import { canResumeEditingLocally } from './videoCompatibility/editingMedia.js'
import { hasChangedTransferDestination, readTransferCheckpoint, reconcileTransferCheckpoint, withholdTransferCheckpoint } from '../coreModules/liveProgress/transferContinuity.js'

// In-memory set to guarantee strict idempotency within the session
const sessionRecoveredJobIds = new Set()

export function resetRecoveryTrackingForTesting() {
  sessionRecoveredJobIds.clear()
}

/**
 * Step 09 (Phase 04) — Automatic Download Recovery (Option A: Resume Existing Job).
 *
 * Scans SQLite for incomplete downloads from previous application sessions.
 * Enforces Global FIFO recovery order (createdAt ASC, id ASC).
 *
 * Handles both online startup and offline startup:
 * 1. Online:
 *    - Verifies disk partial files for interrupted downloading/interrupted jobs.
 *    - If valid: preserves original Job ID, valid progress, and downloaded bytes, restoring to 'queued'.
 *    - If unverified/missing: resets progress/bytes to 0 and restores to 'queued' with the SAME Job ID.
 *    - Enqueues all recovered jobs in global FIFO order.
 * 2. Offline (restarted without internet):
 *    - Preserves partial files and marks incomplete jobs as 'interrupted'.
 *    - Does NOT mark jobs as failed; network recovery service will auto-resume them once internet reconnects.
 *
 * @param {object} [options={}]
 * @param {boolean} [options.autoEnqueue=true] - Whether to immediately submit recovered jobs to queue
 * @param {Function} [options.enqueue] - Custom enqueue callback for testing/dependency injection
 * @param {boolean} [options.isOnline] - Explicit online override for testing
 * @returns {Promise<{ interruptedDownloads: number, interruptedQueuedJobs: number, recoveredJobIds: Array<number> }>}
 */
export async function recoverInterruptedDownloadJobs(options = {}) {
  const sequelize = getDatabase()
  const DownloadJob = sequelize.models.DownloadJob
  const AppSetting = sequelize.models.AppSetting

  const autoEnqueue = options?.autoEnqueue ?? true
  const enqueue = typeof options?.enqueue === 'function' ? options.enqueue : enqueueDownloadJob

  const isOnline =
    typeof options?.isOnline === 'boolean'
      ? options.isOnline
      : await checkNetworkConnectivity({ timeoutMs: 4000 })

  // 1. Resolve and validate configured download folder for verifying partial files
  let downloadPath = null
  try {
    downloadPath = await resolveValidatedDownloadPath(AppSetting)
  } catch {
    downloadPath = null
  }

  // 2. Query all incomplete jobs globally ordered by createdAt ASC, id ASC (Global FIFO)
  const incompleteJobs = await sequelize.transaction(async (transaction) => {
    return await DownloadJob.findAll({
      where: {
        [Op.or]: [
          { status: { [Op.in]: ['downloading', 'interrupted', 'queued'] } },
          { status: 'paused', transfer_checkpoint: { [Op.ne]: null } }
        ]
      },
      order: [
        ['createdAt', 'ASC'],
        ['id', 'ASC']
      ],
      transaction
    })
  })

  // Check currently scheduled jobs in the queue to maintain strict idempotency
  const currentQueueStatus = getQueueStatus()
  const alreadyScheduled = new Set(currentQueueStatus?.scheduledJobIds || [])

  let recoveredDownloadsCount = 0
  let recoveredQueuedCount = 0
  const recoveredJobIds = []

  for (const job of incompleteJobs) {
    if (sessionRecoveredJobIds.has(job.id) || alreadyScheduled.has(job.id)) {
      continue
    }

    sessionRecoveredJobIds.add(job.id)
    if (job.status === 'paused') {
      const partial = downloadPath && !hasChangedTransferDestination(job, downloadPath) &&
        await verifyJobPartialDownload(job.id, downloadPath, {
          transferJob: job,
          savedDownloadedBytes: job.downloaded_bytes, savedProgress: job.progress
        }).catch(() => null)
      const transfer_checkpoint = reconcileTransferCheckpoint(job, downloadPath, partial)
      await job.update(transfer_checkpoint
        ? { transfer_checkpoint, downloaded_bytes: partial.reconciledBytes }
        : { transfer_checkpoint: withholdTransferCheckpoint(job), downloaded_bytes: 0 })
      continue
    }
    if (downloadPath && hasChangedTransferDestination(job, downloadPath)) {
      await job.update({ status: 'failed', error_message: 'The download destination changed. Existing partial files were preserved.' })
      continue
    }

    // Retain complete local editing sources without recalculating transferred bytes.
    // Execution probes the source before using it.
    let localEditingWork
    try {
      localEditingWork = await canResumeEditingLocally(job, downloadPath)
    } catch (error) {
      await job.update({
        status: 'failed',
        error_message: 'Editing source could not be safely recovered.'
      })
      continue
    }
    if (localEditingWork) {
      await job.update({ status: 'queued', progress: 99, error_message: null })
      recoveredDownloadsCount++
      recoveredJobIds.push(job.id)
      continue
    }

    // Handle offline startup
    if (!isOnline) {
      if (!downloadPath) {
        await job.update({
          status: 'failed',
          error_message: 'Recovery failed: Unable to resolve valid download folder path'
        })
        console.warn(
          `[recovery] Offline job ${job.id} failed: Unable to resolve valid download folder path.`
        )
        continue
      }

      let hasValidPartial = false
      let reconciledBytes = 0
      let partialResult

      if (downloadPath) {
        try {
          partialResult = await verifyJobPartialDownload(job.id, downloadPath, {
            transferJob: job,
            savedDownloadedBytes: job.downloaded_bytes,
            savedProgress: job.progress
          })
          hasValidPartial = isPartialDownloadResumable(partialResult)
          if (hasValidPartial) {
            reconciledBytes = partialResult.reconciledBytes
          }
        } catch {
          hasValidPartial = false
        }
      }

      const updatePayload = {
        status: 'interrupted',
        error_message: 'Internet connection is unavailable. Waiting for network connection...'
      }
      if (hasValidPartial) {
        updatePayload.downloaded_bytes = reconciledBytes
        updatePayload.transfer_checkpoint = reconcileTransferCheckpoint(job, downloadPath, partialResult)
      } else {
        // Offline startup can withhold unverified counts without touching
        // artifacts. The existing online recovery path handles unusable data.
        updatePayload.progress = 0
        updatePayload.downloaded_bytes = 0
        updatePayload.total_bytes = null
        updatePayload.total_bytes_is_estimate = false
        updatePayload.transfer_checkpoint = withholdTransferCheckpoint(job)
      }

      const originalStatus = job.status
      await job.update(updatePayload)

      if (originalStatus === 'queued') {
        recoveredQueuedCount++
      } else {
        recoveredDownloadsCount++
      }
      continue
    }

    // Online recovery flow:
    if (job.status === 'downloading' || job.status === 'interrupted' ||
        (job.status === 'queued' && (job.downloaded_bytes > 0 || job.progress > 0 || readTransferCheckpoint(job)))) {
      if (!downloadPath) {
        await job.update({
          status: 'failed',
          error_message: 'Recovery failed: Unable to resolve valid download folder path'
        })
        console.warn(
          `[recovery] Job ${job.id} failed: Unable to resolve valid download folder path.`
        )
        continue
      }

      let hasValidPartial = false
      let reconciledBytes = 0
      let partialResult

      if (downloadPath) {
        try {
          partialResult = await verifyJobPartialDownload(job.id, downloadPath, {
            transferJob: job,
            savedDownloadedBytes: job.downloaded_bytes,
            savedProgress: job.progress
          })
          hasValidPartial = isPartialDownloadResumable(partialResult)
          if (hasValidPartial) {
            reconciledBytes = partialResult.reconciledBytes
          }
        } catch {
          hasValidPartial = false
        }
      }

      if (hasValidPartial) {
        // Option A: Preserve valid progress and downloaded bytes
        await job.update({
          status: 'queued',
          downloaded_bytes: reconciledBytes,
          transfer_checkpoint: reconcileTransferCheckpoint(job, downloadPath, partialResult),
          error_message: null
        })
        console.log(
          `[recovery] Resumable job ${job.id} preserved (progress: ${job.progress}%, bytes: ${reconciledBytes})`
        )
      } else {
        if (readTransferCheckpoint(job)?.bytes > 0 ||
            (partialResult?.isValid && !(job.downloaded_bytes > 0) && !(job.progress > 0))) {
          await job.update({ status: 'failed', error_message: 'Retained transfer data could not be verified. Existing partial files were preserved.' })
          continue
        }
        // No valid partial download: safely clean unusable fragments and restart from 0 with same Job ID
        let cleanupFailed = false
        let cleanupErrorMsg = null
        if (downloadPath) {
          try {
            const cleanResult = await cleanupJobTemporaryFiles(job.id, downloadPath)
            if (cleanResult && cleanResult.success === false) {
              cleanupFailed = true
              cleanupErrorMsg = cleanResult.error || 'Failed to cleanup temporary files'
            }
          } catch (cleanErr) {
            cleanupFailed = true
            cleanupErrorMsg = cleanErr.message
          }
        }

        if (cleanupFailed) {
          await job.update({
            status: 'failed',
            error_message: `Recovery cleanup failed: ${cleanupErrorMsg}`
          })
          console.warn(
            `[recovery] Job ${job.id} cleanup failed: ${cleanupErrorMsg}. Marked as failed.`
          )
          continue
        }

        await job.update({
          status: 'queued',
          progress: 0,
          downloaded_bytes: 0,
          total_bytes: null,
          total_bytes_is_estimate: false,
          transfer_checkpoint: null,
          error_message: null
        })
        console.log(`[recovery] Unverified job ${job.id} reset to zero for fresh restart`)
      }

      recoveredDownloadsCount++
      recoveredJobIds.push(job.id)
    } else if (job.status === 'queued') {
      if (!downloadPath) {
        await job.update({
          status: 'failed',
          error_message: 'Recovery failed: Unable to resolve valid download folder path'
        })
        console.warn(
          `[recovery] Queued job ${job.id} failed: Unable to resolve valid download folder path.`
        )
        continue
      }

      await job.update({
        status: 'queued',
        error_message: null
      })

      recoveredQueuedCount++
      recoveredJobIds.push(job.id)
    }
  }

  // 3. Submit recovered jobs to download queue in global FIFO order
  if (autoEnqueue && recoveredJobIds.length > 0) {
    for (const jobId of recoveredJobIds) {
      try {
        enqueue(jobId)
      } catch (enqueueErr) {
        console.warn(`[recovery] Failed to enqueue recovered job ${jobId}:`, enqueueErr.message)
      }
    }
  }

  return {
    interruptedDownloads: recoveredDownloadsCount,
    interruptedQueuedJobs: recoveredQueuedCount,
    recoveredJobIds
  }
}
