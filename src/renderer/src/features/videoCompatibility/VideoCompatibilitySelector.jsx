const options = [
  {
    id: 'editing',
    label: 'Editing & Playback',
    description: 'Best for video editing and everyday playback.',
    detail: 'May take longer if conversion is needed.'
  },
  {
    id: 'original',
    label: 'Original Quality',
    description: 'Preserves the original video quality where possible.',
    detail: 'Some video editors may not support the file.'
  }
]

export default function VideoCompatibilitySelector({ value, onChange, disabled }) {
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2 disabled:opacity-60">
      <legend className="text-xs font-bold uppercase tracking-wider text-text-muted">
        MP4 download mode
      </legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map(({ id, label, description, detail }) => (
          <label
            key={id}
            className="flex cursor-pointer items-start gap-3 rounded-xl border border-primary/20 bg-surface p-3 text-text has-checked:border-primary"
          >
            <input
              className="mt-1 accent-primary focus-visible:outline-2 focus-visible:outline-primary"
              type="radio"
              name="video-download-mode"
              value={id}
              checked={value === id}
              onChange={() => onChange(id)}
              aria-label={label}
              aria-describedby={'video-mode-' + id}
            />
            <span>
              <span className="font-semibold">{label}</span>
              {id === 'editing' && (
                <span className="ml-2 text-xs font-medium text-primary">Recommended</span>
              )}
              <span id={'video-mode-' + id} className="mt-1 block text-xs text-text-muted">
                {description} {detail}
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
