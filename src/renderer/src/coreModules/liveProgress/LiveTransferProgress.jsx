import { formatBytes } from '../../utils/mediaMetadata.js'
import { formatDownloadSpeed, formatEta } from '../../utils/downloadPresentation.js'

const STAGES = {
  finishing_transfer: 'Waiting for the next stage',
  merging: 'Merging streams', preparing: 'Preparing video', remuxing: 'Preparing video for editing',
  waiting_for_processing: 'Waiting for processing resources',
  converting_video: 'Converting video', converting_audio: 'Converting audio', verifying: 'Verifying output',
  saving: 'Saving file'
}

export function withLiveProgress(item, snapshot) {
  if (item.status !== 'downloading') {
    const stage = item.status === 'paused' ? 'paused' : item.status === 'interrupted' ? 'interrupted'
      : item.status === 'queued' && (item.displayStatus === 'resuming' || item.downloadedBytes > 0) ? 'restoring' : null
    return stage ? { ...item, live: retainedSnapshot(item, stage), processing: null } : item
  }
  if (snapshot?.attempt <= item.retainedTransfer?.attempt) snapshot = null
  if (snapshot?.finished) {
    const processing = snapshot.processing
    const label = STAGES[processing?.stage ?? snapshot.stage] ?? 'Finalizing'
    const eta = formatEta(processing?.eta)
    return { ...item, live: snapshot, processing: {
      label, percent: Number.isInteger(processing?.percent) ? processing.percent : null,
      ...(eta ? { eta } : {}),
      transfer: snapshot.bytes > 0 ? `Download finished — ${formatBytes(snapshot.bytes)}` : 'Download finished'
    } }
  }
  const preparing = snapshot?.stage === 'preparing' && snapshot.total == null && snapshot.bytes === item.downloadedBytes
  const live = ((!snapshot || preparing) && item.downloadedBytes > 0)
    ? retainedSnapshot(item, 'restoring') : snapshot
  return { ...item, live, processing: snapshot ? null : item.processing, speedText: null }
}

function retainedSnapshot(item, stage) {
  const bytes = item.downloadedBytes
  const evidence = item.retainedTransfer
  const trustworthy = evidence?.bytes === bytes && Number.isSafeInteger(evidence.total) &&
    evidence.total > 0 && evidence.total >= bytes && ['exact', 'estimated'].includes(evidence.confidence)
  const total = trustworthy ? evidence.total : null
  return { bytes, total, confidence: trustworthy ? evidence.confidence : 'unknown', stage,
    percent: total === null ? null : Math.min(99.9, Math.round((bytes / total) * 1000) / 10) }
}

export default function LiveTransferProgress({ item }) {
  const source = item.live
  const bytes = source?.bytes ?? item.downloadedBytes
  const total = source?.total > 0 ? source.total : null
  const percent = Number.isFinite(source?.percent) && source.percent >= 0 && source.percent < 100
    ? source.percent : null
  const preparing = source ? source.stage === 'preparing' : bytes === 0
  const paused = source?.stage === 'paused'
  const interrupted = source?.stage === 'interrupted'
  const restoring = source?.stage === 'restoring' || (preparing && bytes > 0)
  const inactive = paused || interrupted || restoring
  const label = paused ? 'Paused' : interrupted ? 'Waiting for connection'
    : restoring ? 'Restoring download' : preparing ? 'Preparing download' : source?.stalled ? 'Waiting for transfer' : 'Downloading'
  const eta = formatEta(source?.eta)
  return (
    <div className="flex flex-col gap-1 text-[10px] text-text-muted">
      <div className="flex items-center justify-between gap-2">
        <span>{total ? `${formatBytes(bytes)} / ${source.confidence === 'estimated' ? '~' : ''}${formatBytes(total)}` :
          bytes > 0 ? `${formatBytes(bytes)} downloaded` : label}</span>
        {percent !== null && <span className="font-bold text-text">{source.confidence === 'estimated' ? '~' : ''}{percent}%</span>}
      </div>
      <progress aria-label={item.status === 'downloading' ? 'Network transfer' : 'Download progress'} max={100}
        value={percent ?? undefined} className="download-progress-bar h-1.5 w-full" />
      <div className="flex items-center justify-between gap-2">
        <span className={paused ? 'text-purple-400' : interrupted ? 'text-amber-400' : undefined}>
          {source?.speed > 0 ? formatDownloadSpeed(source.speed) : label}</span>
        <span>{eta ? `${eta} remaining` : paused || interrupted ? '0 KB/s'
          : !preparing && !inactive ? total === null ? 'Total size unavailable' : 'ETA unavailable' : null}</span>
      </div>
    </div>
  )
}
