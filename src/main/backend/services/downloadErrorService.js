// Machine-readable download error codes
export const DOWNLOAD_ERROR_CODES = Object.freeze({
  NETWORK_ERROR: 'NETWORK_ERROR',
  NETWORK_TIMEOUT: 'NETWORK_TIMEOUT',
  RATE_LIMITED: 'RATE_LIMITED',
  MEDIA_UNAVAILABLE: 'MEDIA_UNAVAILABLE',
  SOURCE_ACCESS_DENIED: 'SOURCE_ACCESS_DENIED',
  FORMAT_UNAVAILABLE: 'FORMAT_UNAVAILABLE',
  MEDIA_ENGINE_PARTIAL_FORMATS: 'MEDIA_ENGINE_PARTIAL_FORMATS',
  JAVASCRIPT_RUNTIME_NOT_FOUND: 'JAVASCRIPT_RUNTIME_NOT_FOUND',
  EDITING_PLAN_INVALID: 'EDITING_PLAN_INVALID',
  EDITING_SOURCE_UNAVAILABLE: 'EDITING_SOURCE_UNAVAILABLE',
  EDITING_PUBLICATION_FAILED: 'EDITING_PUBLICATION_FAILED',
  YT_DLP_NOT_FOUND: 'YT_DLP_NOT_FOUND',
  FFMPEG_NOT_FOUND: 'FFMPEG_NOT_FOUND',
  FFPROBE_NOT_FOUND: 'FFPROBE_NOT_FOUND',
  FFPROBE_FAILED: 'FFPROBE_FAILED',
  YT_DLP_FAILED: 'YT_DLP_FAILED',
  FFMPEG_FAILED: 'FFMPEG_FAILED',
  DISK_FULL: 'DISK_FULL',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  OUTPUT_VERIFICATION_FAILED: 'OUTPUT_VERIFICATION_FAILED',
  EDITING_PROFILE_UNAVAILABLE: 'EDITING_PROFILE_UNAVAILABLE',
  DATABASE_ERROR: 'DATABASE_ERROR',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR'
})

// Safe, user-facing error messages corresponding to each error code
export const DEFAULT_ERROR_MESSAGES = Object.freeze({
  [DOWNLOAD_ERROR_CODES.NETWORK_ERROR]:
    'Network connection failed. Check your internet connection and try again.',
  [DOWNLOAD_ERROR_CODES.NETWORK_TIMEOUT]: 'The download connection timed out. Please try again.',
  [DOWNLOAD_ERROR_CODES.RATE_LIMITED]:
    'The media provider is temporarily limiting requests. Please try again later.',
  [DOWNLOAD_ERROR_CODES.MEDIA_UNAVAILABLE]: 'This media is unavailable or cannot be accessed.',
  [DOWNLOAD_ERROR_CODES.SOURCE_ACCESS_DENIED]:
    'This media requires access that is not available to the downloader.',
  [DOWNLOAD_ERROR_CODES.FORMAT_UNAVAILABLE]:
    'The requested media format or quality is not available.',
  [DOWNLOAD_ERROR_CODES.MEDIA_ENGINE_PARTIAL_FORMATS]:
    'A provider JavaScript error left the selected source unavailable. Retry after the media engine compatibility issue is addressed.',
  [DOWNLOAD_ERROR_CODES.JAVASCRIPT_RUNTIME_NOT_FOUND]:
    'The bundled Node.js runtime is missing or invalid. Verify the application binaries before retrying.',
  [DOWNLOAD_ERROR_CODES.EDITING_PLAN_INVALID]:
    'No exact Editing & Playback source was prepared. Analyze the link again and retry.',
  [DOWNLOAD_ERROR_CODES.EDITING_SOURCE_UNAVAILABLE]:
    'The provider did not return the exact source selected for this job. Analyze the link again and retry.',
  [DOWNLOAD_ERROR_CODES.EDITING_PUBLICATION_FAILED]:
    'Could not publish the verified video without overwriting a file. Verify the folder supports hard links and is writable.',
  [DOWNLOAD_ERROR_CODES.YT_DLP_NOT_FOUND]:
    'yt-dlp executable was not found. Please ensure yt-dlp is installed and available in PATH.',
  [DOWNLOAD_ERROR_CODES.FFMPEG_NOT_FOUND]:
    'FFmpeg executable was not found. Please ensure FFmpeg is installed and available in PATH.',
  [DOWNLOAD_ERROR_CODES.FFPROBE_NOT_FOUND]:
    'FFprobe executable was not found. FFmpeg tools must be available in PATH.',
  [DOWNLOAD_ERROR_CODES.FFPROBE_FAILED]:
    'FFprobe could not inspect the downloaded file. The output has been preserved for another verification attempt.',
  [DOWNLOAD_ERROR_CODES.YT_DLP_FAILED]:
    'Download engine encountered an error while processing the media.',
  [DOWNLOAD_ERROR_CODES.FFMPEG_FAILED]: 'Audio or video processing failed.',
  [DOWNLOAD_ERROR_CODES.DISK_FULL]: 'Not enough disk space to complete the download.',
  [DOWNLOAD_ERROR_CODES.PERMISSION_DENIED]:
    'The application does not have permission to write to the selected location.',
  [DOWNLOAD_ERROR_CODES.OUTPUT_VERIFICATION_FAILED]:
    'Downloaded file could not be verified or is corrupted.',
  [DOWNLOAD_ERROR_CODES.EDITING_PROFILE_UNAVAILABLE]:
    'This file cannot meet the Editing & Playback profile. Try Original Quality.',
  [DOWNLOAD_ERROR_CODES.DATABASE_ERROR]:
    'The database was temporarily busy and could not record the download. Please retry.',
  [DOWNLOAD_ERROR_CODES.UNKNOWN_ERROR]: 'The download failed due to an unexpected error.'
})

/**
 * Custom error class for classified download failures.
 * Encapsulates machine-readable error codes and safe user messages while preserving internal causes.
 */
export class DownloadError extends Error {
  constructor(code, message = null, options = {}) {
    const defaultMsg = DEFAULT_ERROR_MESSAGES[code] || DEFAULT_ERROR_MESSAGES.UNKNOWN_ERROR
    const finalMsg = message || defaultMsg

    super(finalMsg, { cause: options.cause })

    this.name = 'DownloadError'
    this.code = code
    this.userMessage = finalMsg
    this.details = options.details ?? null
  }
}

/**
 * Classifies an unknown error or child process failure into a structured category.
 *
 * @param {Error|string|object} error
 * @param {object} [context={}]
 * @param {string} [context.target] - Target tool or process name ('yt-dlp', 'ffmpeg', 'ffprobe')
 * @param {string} [context.step] - Step name ('file_verification', 'preparation', etc.)
 * @param {string} [context.stderr] - Process stderr diagnostics
 * @returns {{ code: string, message: string, isCancelled?: boolean, technicalDetails?: string }}
 */
export function classifyDownloadError(error, context = {}) {
  // 1. Preserve intentional download cancellation
  if (
    error?.name === 'DownloadCancelledError' ||
    error?.isCancelled === true ||
    context?.isCancelled === true
  ) {
    return {
      code: 'CANCELLED',
      message: 'Download was cancelled',
      isCancelled: true
    }
  }

  // 2. Already classified DownloadError
  if (error instanceof DownloadError) {
    return {
      code: error.code,
      message:
        error.userMessage ||
        DEFAULT_ERROR_MESSAGES[error.code] ||
        DEFAULT_ERROR_MESSAGES.UNKNOWN_ERROR,
      technicalDetails: error.message
    }
  }

  // Step 04.40 - URL Security failure classification
  if (error?.name === 'UrlSecurityError') {
    const isDnsFailure = error.code === 'DNS_LOOKUP_FAILED'
    return {
      code: isDnsFailure
        ? DOWNLOAD_ERROR_CODES.NETWORK_ERROR
        : DOWNLOAD_ERROR_CODES.SOURCE_ACCESS_DENIED,
      message: error.userMessage || DEFAULT_ERROR_MESSAGES.SOURCE_ACCESS_DENIED,
      technicalDetails: error.message
    }
  }

  // 3. Already formatted message check: "[CODE] Message"
  const rawErrorMessage = typeof error === 'string' ? error : error?.message
  if (typeof rawErrorMessage === 'string' && /^\[[A-Z_]+\]\s/.test(rawErrorMessage)) {
    const match = rawErrorMessage.match(/^\[([A-Z_]+)\]\s+(.*)$/)
    if (match && DOWNLOAD_ERROR_CODES[match[1]]) {
      return {
        code: match[1],
        message: match[2].trim(),
        technicalDetails: rawErrorMessage
      }
    }
  }

  // 4. Inspect Node.js system error codes
  const systemCode = error?.code || error?.cause?.code || context?.code

  if (systemCode === 'ENOSPC') {
    return {
      code: DOWNLOAD_ERROR_CODES.DISK_FULL,
      message: DEFAULT_ERROR_MESSAGES.DISK_FULL
    }
  }

  if (['EACCES', 'EPERM', 'EROFS'].includes(systemCode)) {
    return {
      code: DOWNLOAD_ERROR_CODES.PERMISSION_DENIED,
      message: DEFAULT_ERROR_MESSAGES.PERMISSION_DENIED
    }
  }

  if (systemCode === 'ENOENT') {
    const target = (context?.target || '').toLowerCase()
    const msg = (rawErrorMessage || '').toLowerCase()

    if (target === 'yt-dlp' || msg.includes('yt-dlp')) {
      return {
        code: DOWNLOAD_ERROR_CODES.YT_DLP_NOT_FOUND,
        message: DEFAULT_ERROR_MESSAGES.YT_DLP_NOT_FOUND
      }
    }

    if (target === 'ffmpeg' || msg.includes('ffmpeg')) {
      return {
        code: DOWNLOAD_ERROR_CODES.FFMPEG_NOT_FOUND,
        message: DEFAULT_ERROR_MESSAGES.FFMPEG_NOT_FOUND
      }
    }

    if (target === 'ffprobe' || msg.includes('ffprobe')) {
      return {
        code: DOWNLOAD_ERROR_CODES.FFPROBE_NOT_FOUND,
        message: DEFAULT_ERROR_MESSAGES.FFPROBE_NOT_FOUND
      }
    }

    if (context?.step === 'file_verification' || msg.includes('downloaded file does not exist')) {
      return {
        code: DOWNLOAD_ERROR_CODES.OUTPUT_VERIFICATION_FAILED,
        message: DEFAULT_ERROR_MESSAGES.OUTPUT_VERIFICATION_FAILED
      }
    }
  }

  if (
    [
      'ECONNRESET',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'DNS_LOOKUP_FAILED',
      'ENETUNREACH',
      'EHOSTUNREACH',
      'EPIPE'
    ].includes(systemCode)
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.NETWORK_ERROR,
      message: DEFAULT_ERROR_MESSAGES.NETWORK_ERROR
    }
  }

  if (systemCode === 'ETIMEDOUT') {
    return {
      code: DOWNLOAD_ERROR_CODES.NETWORK_TIMEOUT,
      message: DEFAULT_ERROR_MESSAGES.NETWORK_TIMEOUT
    }
  }

  // 5. Inspect combined text diagnostics (message + stderr)
  const rawTexts = [rawErrorMessage, context?.stderr, error?.cause?.message, context?.errorOutput]

  const combinedText = rawTexts.filter((t) => typeof t === 'string' && t.trim()).join(' ')
  const lowerText = combinedText.toLowerCase()

  // Rate Limiting (HTTP 429)
  if (
    lowerText.includes('429') ||
    lowerText.includes('too many requests') ||
    lowerText.includes('rate-limited') ||
    lowerText.includes('rate limited')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.RATE_LIMITED,
      message: DEFAULT_ERROR_MESSAGES.RATE_LIMITED
    }
  }

  // Media Unavailable (404 / Video unavailable / Content removed)
  if (
    lowerText.includes('video unavailable') ||
    lowerText.includes('this video is unavailable') ||
    lowerText.includes('this video has been removed') ||
    lowerText.includes('video not found') ||
    lowerText.includes('content is not available') ||
    lowerText.includes('tweet has been deleted') ||
    lowerText.includes('this tweet has been deleted') ||
    lowerText.includes('tweet unavailable') ||
    lowerText.includes('this tweet is unavailable') ||
    lowerText.includes('post has been removed') ||
    lowerText.includes('this post has been deleted') ||
    lowerText.includes('post unavailable') ||
    lowerText.includes('http error 404') ||
    lowerText.includes('404 not found') ||
    lowerText.includes('media item or source url not found') ||
    lowerText.includes('the playlist does not exist')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.MEDIA_UNAVAILABLE,
      message: DEFAULT_ERROR_MESSAGES.MEDIA_UNAVAILABLE
    }
  }

  // Source Access Restrictions (401 / 403 / Login / Private)
  if (
    lowerText.includes('http error 401') ||
    lowerText.includes('http error 403') ||
    lowerText.includes('403 forbidden') ||
    lowerText.includes('sign in to confirm your age') ||
    lowerText.includes('login required') ||
    lowerText.includes('private video') ||
    lowerText.includes('this video requires payment') ||
    lowerText.includes('members-only') ||
    lowerText.includes('account has been terminated')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.SOURCE_ACCESS_DENIED,
      message: DEFAULT_ERROR_MESSAGES.SOURCE_ACCESS_DENIED
    }
  }

  // Missing tools reported in process diagnostics
  if (lowerText.includes('ffprobe was not found') || lowerText.includes('ffprobe: not found')) {
    return {
      code: DOWNLOAD_ERROR_CODES.FFPROBE_NOT_FOUND,
      message: DEFAULT_ERROR_MESSAGES.FFPROBE_NOT_FOUND
    }
  }

  if (
    lowerText.includes('ffmpeg not found') ||
    lowerText.includes('ffmpeg was not found') ||
    lowerText.includes('please install ffmpeg')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.FFMPEG_NOT_FOUND,
      message: DEFAULT_ERROR_MESSAGES.FFMPEG_NOT_FOUND
    }
  }

  if (lowerText.includes('yt-dlp: not found') || lowerText.includes('yt-dlp was not found')) {
    return {
      code: DOWNLOAD_ERROR_CODES.YT_DLP_NOT_FOUND,
      message: DEFAULT_ERROR_MESSAGES.YT_DLP_NOT_FOUND
    }
  }

  // Unsupported or unavailable media format
  if (
    lowerText.includes('requested format is not available') ||
    lowerText.includes('requested video quality') ||
    lowerText.includes('no compatible mp4 video/audio format found') ||
    lowerText.includes('unsupported mp4 quality') ||
    lowerText.includes('format is not available')
  ) {
    const isSpecific =
      typeof rawErrorMessage === 'string' &&
      (rawErrorMessage.includes('Requested video quality') ||
        rawErrorMessage.includes('Unsupported MP4 quality'))
    return {
      code: DOWNLOAD_ERROR_CODES.FORMAT_UNAVAILABLE,
      message: isSpecific ? rawErrorMessage : DEFAULT_ERROR_MESSAGES.FORMAT_UNAVAILABLE
    }
  }

  // Disk full reported in stderr
  if (
    lowerText.includes('no space left on device') ||
    lowerText.includes('disk full') ||
    lowerText.includes('not enough disk space')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.DISK_FULL,
      message: DEFAULT_ERROR_MESSAGES.DISK_FULL
    }
  }

  // Filesystem permission denied reported in stderr
  if (lowerText.includes('permission denied') || lowerText.includes('operation not permitted')) {
    return {
      code: DOWNLOAD_ERROR_CODES.PERMISSION_DENIED,
      message: DEFAULT_ERROR_MESSAGES.PERMISSION_DENIED
    }
  }

  // FFmpeg Processing / Conversion failure
  if (
    lowerText.includes('error running ffmpeg') ||
    lowerText.includes('postprocessing: error') ||
    lowerText.includes('conversion failed') ||
    lowerText.includes('audio conversion failed') ||
    lowerText.includes('ffmpeg error')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.FFMPEG_FAILED,
      message: DEFAULT_ERROR_MESSAGES.FFMPEG_FAILED
    }
  }

  // Network Timeout in stderr
  if (
    lowerText.includes('the read operation timed out') ||
    lowerText.includes('connection timed out') ||
    lowerText.includes('socket.timeout') ||
    lowerText.includes('operation timed out')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.NETWORK_TIMEOUT,
      message: DEFAULT_ERROR_MESSAGES.NETWORK_TIMEOUT
    }
  }

  // Network Error in stderr
  if (
    lowerText.includes('unable to download webpage') ||
    lowerText.includes('temporary failure in name resolution') ||
    lowerText.includes('name or service not known') ||
    lowerText.includes('getaddrinfo failed') ||
    lowerText.includes('getaddrinfo enotfound') ||
    lowerText.includes('unable to connect') ||
    lowerText.includes('failed to resolve') ||
    lowerText.includes('network is unreachable') ||
    lowerText.includes('connection reset by peer') ||
    lowerText.includes('connection refused') ||
    lowerText.includes('econnrefused') ||
    lowerText.includes('remote end closed connection') ||
    lowerText.includes('incompleteread') ||
    lowerText.includes('network error')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.NETWORK_ERROR,
      message: DEFAULT_ERROR_MESSAGES.NETWORK_ERROR
    }
  }

  // Output verification failure
  if (
    context?.step === 'file_verification' ||
    lowerText.includes('final mp3 verification failed') ||
    lowerText.includes('final mp4 verification failed') ||
    lowerText.includes('final media verification failed') ||
    lowerText.includes('downloaded file does not exist') ||
    lowerText.includes('downloaded path is not a file') ||
    lowerText.includes('downloaded file is empty') ||
    lowerText.includes('downloaded file format does not match') ||
    lowerText.includes('yt-dlp did not return a final file path')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.OUTPUT_VERIFICATION_FAILED,
      message: DEFAULT_ERROR_MESSAGES.OUTPUT_VERIFICATION_FAILED
    }
  }

  // General yt-dlp execution error
  if (lowerText.includes('yt-dlp failed') || context?.target === 'yt-dlp') {
    return {
      code: DOWNLOAD_ERROR_CODES.YT_DLP_FAILED,
      message: DEFAULT_ERROR_MESSAGES.YT_DLP_FAILED
    }
  }

  // Database locking or access error (SQLite busy/locked or SequelizeTimeoutError)
  if (
    error?.name === 'SequelizeTimeoutError' ||
    error?.name === 'SequelizeDatabaseError' ||
    error?.name === 'SequelizeConnectionError' ||
    error?.name === 'SequelizeUniqueConstraintError' ||
    error?.name === 'SequelizeForeignKeyConstraintError' ||
    [
      'SQLITE_BUSY',
      'SQLITE_LOCKED',
      'SQLITE_CONSTRAINT',
      'SQLITE_IOERR',
      'SQLITE_CORRUPT'
    ].includes(systemCode) ||
    [
      'SQLITE_BUSY',
      'SQLITE_LOCKED',
      'SQLITE_CONSTRAINT',
      'SQLITE_IOERR',
      'SQLITE_CORRUPT'
    ].includes(error?.parent?.code) ||
    [
      'SQLITE_BUSY',
      'SQLITE_LOCKED',
      'SQLITE_CONSTRAINT',
      'SQLITE_IOERR',
      'SQLITE_CORRUPT'
    ].includes(error?.original?.code) ||
    lowerText.includes('sqlite_busy') ||
    lowerText.includes('database is locked') ||
    lowerText.includes('database locked') ||
    lowerText.includes('sqlite_') ||
    lowerText.includes('sqlite error')
  ) {
    return {
      code: DOWNLOAD_ERROR_CODES.DATABASE_ERROR,
      message: DEFAULT_ERROR_MESSAGES.DATABASE_ERROR
    }
  }

  // Safe fallback for unclassified errors
  return {
    code: DOWNLOAD_ERROR_CODES.UNKNOWN_ERROR,
    message: DEFAULT_ERROR_MESSAGES.UNKNOWN_ERROR
  }
}

/**
 * Formats an error into a standardized, backwards-compatible string representation for SQLite storage.
 * e.g. "[NETWORK_TIMEOUT] The download connection timed out. Please try again."
 *
 * @param {Error|string|object} error
 * @param {object} [context={}]
 * @returns {string}
 */
export function formatDownloadErrorMessage(error, context = {}) {
  const classified = classifyDownloadError(error, context)
  if (classified.isCancelled) {
    return 'Download was cancelled'
  }
  return `[${classified.code}] ${classified.message}`
}

/**
 * Step 09 Section B - Detects whether an error or stderr output represents a transient
 * network disconnection/timeout that should trigger automatic recovery rather than permanent failure.
 *
 * Excludes intentional cancellations, HTTP 429 rate-limiting, authentication/login errors,
 * PO token issues, private/deleted media, format unavailable, and filesystem permissions.
 *
 * @param {Error|string|object} error
 * @param {object} [context={}]
 * @returns {boolean}
 */
export function isTransientNetworkError(error, context = {}) {
  if (!error) return false
  if (
    error?.name === 'DownloadCancelledError' ||
    error?.name === 'DownloadInterruptedError' ||
    error?.name === 'DownloadPausedError' ||
    error?.isCancelled === true ||
    context?.isCancelled === true
  ) {
    return false
  }

  // Diagnostic text check (strictly exclude rate limits, auth, or explicit unavailables)
  const rawTexts = [
    typeof error === 'string' ? error : error?.message,
    error?.cause?.message,
    error?.cause?.stderr,
    error?.stderr,
    context?.stderr
  ]
  const text = rawTexts
    .filter((t) => typeof t === 'string')
    .join(' ')
    .toLowerCase()

  if (
    text.includes('429') ||
    text.includes('too many requests') ||
    text.includes('rate-limited') ||
    text.includes('rate limited') ||
    text.includes('sign in') ||
    text.includes('login required') ||
    text.includes('403 forbidden') ||
    text.includes('401') ||
    text.includes('po token') ||
    text.includes('private video') ||
    text.includes('format is not available') ||
    text.includes('permission denied')
  ) {
    return false
  }

  const code = error?.code
  if ([DOWNLOAD_ERROR_CODES.NETWORK_ERROR, DOWNLOAD_ERROR_CODES.NETWORK_TIMEOUT, 'DNS_LOOKUP_FAILED'].includes(code)) {
    return true
  }
  // Preserve typed terminal failures even when their diagnostic mentions a timeout.
  if ((Object.hasOwn(DOWNLOAD_ERROR_CODES, code) &&
      ![DOWNLOAD_ERROR_CODES.UNKNOWN_ERROR, DOWNLOAD_ERROR_CODES.YT_DLP_FAILED].includes(code)) ||
      ['YOUTUBE_RATE_LIMITED', 'YOUTUBE_PO_TOKEN_REQUIRED', 'YOUTUBE_AUTH_REQUIRED', 'AUTH_REQUIRED',
        'HTTP_FORBIDDEN', 'VIDEO_REMOVED', 'NO_FORMATS_FOUND', 'INVALID_URL', 'JS_CHALLENGE_FAILED'].includes(code)) {
    return false
  }

  // Inspect classified code
  const classified = classifyDownloadError(error, context)
  if (
    classified.code === DOWNLOAD_ERROR_CODES.NETWORK_ERROR ||
    classified.code === DOWNLOAD_ERROR_CODES.NETWORK_TIMEOUT
  ) {
    return true
  }
  if (![DOWNLOAD_ERROR_CODES.UNKNOWN_ERROR, DOWNLOAD_ERROR_CODES.YT_DLP_FAILED].includes(classified.code)) {
    return false
  }

  // Inspect system error codes
  const systemCode = String(
    error?.code || error?.cause?.code || error?.original?.code || context?.code || ''
  ).toUpperCase()

  if (
    [
      'ECONNRESET',
      'ENOTFOUND',
      'ETIMEDOUT',
      'ENETUNREACH',
      'EHOSTUNREACH',
      'EPIPE',
      'EAI_AGAIN'
    ].includes(systemCode)
  ) {
    return true
  }

  return (
    (context.step === 'preparation' &&
      /\b(?:enotfound|eai_again|econnrefused|econnreset|etimedout|ehostunreach|enetunreach)\b|timed out|temporary failure in name resolution|getaddrinfo\s+(?:enotfound|failed)|unable to connect/i.test(text)) ||
    text.includes('network is unreachable') ||
    text.includes('connection reset by peer') ||
    text.includes('connection timed out') ||
    text.includes('getaddrinfo failed') ||
    text.includes('failed to resolve') ||
    text.includes('the read operation timed out') ||
    text.includes('remote end closed connection') ||
    text.includes('incompleteread') ||
    text.includes('giving up after') ||
    text.includes('bytes read')
  )
}
