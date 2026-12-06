export default function EditingProcessingProgress({ processing }) {
  return (
    <div className="flex flex-col gap-1 text-[10px] text-text-muted" role="status">
      <span>{processing.transfer}</span>
      <span className="font-medium text-text">
        {processing.label}{processing.percent === null ? '…' : ` — ${processing.percent}%`}
      </span>
      <progress
        aria-label={processing.label}
        max={100}
        value={processing.percent ?? undefined}
        className="download-progress-bar h-1.5 w-full"
      />
      {processing.eta && <span>{processing.eta} remaining in processing</span>}
    </div>
  )
}
