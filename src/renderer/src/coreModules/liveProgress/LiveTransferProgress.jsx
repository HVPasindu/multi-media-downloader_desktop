import { formatBytes } from '../../utils/mediaMetadata.js'
import { formatDownloadSpeed, formatEta } from '../../utils/downloadPresentation.js'

const STAGES = {
  finishing_transfer: 'Waiting for the next stage',
  merging: 'Merging streams', preparing: 'Preparing video', remuxing: 'Preparing video for editing',
  converting_video: 'Converting video', converting_audio: 'Converting audio', verifying: 'Verifying output',
  saving: 'Saving file'
}

export function withLiveProgress(item, snapshot) {
  if (item.status !== 'downloading') return item
  if (snapshot?.finished) {
    const processing = snapshot.processing
    const label = STAGES[processing?.stage ?? snapshot.stage] ?? 'Finalizing'
    return { ...item, live: snapshot, processing: {
      label, percent: Number.isInteger(processing?.percent) ? processing.percent : null,
      transfer: snapshot.bytes > 0 ? `Download finished — ${formatBytes(snapshot.bytes)}` : 'Download finished'
    } }
  }
  return { ...item, live: snapshot, processing: snapshot ? null : item.processing, speedText: null }
}

export default function LiveTransferProgress({ item }) {
  const source = item.live
  const bytes = source?.bytes ?? item.downloadedBytes
  const total = source?.total > 0 ? source.total : null
  const percent = Number.isFinite(source?.percent) && source.percent >= 0 && source.percent < 100
    ? source.percent : null
  const preparing = source ? source.stage === 'preparing' : bytes === 0
  const label = preparing ? 'Preparing download' : source?.stalled ? 'Waiting for transfer' : 'Downloading'
  const eta = formatEta(source?.eta)
  return (
    <div className="flex flex-col gap-1 text-[10px] text-text-muted">
      <div className="flex items-center justify-between gap-2">
        <span>{total ? `${formatBytes(bytes)} / ${source.confidence === 'estimated' ? '~' : ''}${formatBytes(total)}` :
          bytes > 0 ? `${formatBytes(bytes)} downloaded` : label}</span>
        {percent !== null && <span className="font-bold text-text">{source.confidence === 'estimated' ? '~' : ''}{percent}%</span>}
      </div>
      <progress aria-label="Network transfer" max={100} value={percent ?? undefined} className="download-progress-bar h-1.5 w-full" />
      <div className="flex items-center justify-between gap-2">
        <span>{source?.speed > 0 ? formatDownloadSpeed(source.speed) : label}</span>
        <span>{eta ? `${eta} remaining` : !preparing ? total === null ? 'Total size unavailable' : 'ETA unavailable' : null}</span>
      </div>
    </div>
  )
}
