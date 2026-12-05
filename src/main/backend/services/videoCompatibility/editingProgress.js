// FFmpeg's out_time_us is an output timestamp in microseconds. A timestamp
// alone cannot establish successful processing or final file verification.
export function createEditingProgress(duration, onProgress, now = () => performance.now()) {
  if (typeof duration !== 'number' && (typeof duration !== 'string' || !/^\d+(?:\.\d+)?$/.test(duration))) {
    return () => {}
  }
  const seconds = Number(duration)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > Number.MAX_SAFE_INTEGER / 1e6) {
    return () => {}
  }

  let lastPercent = -1
  let lastUpdate = -Infinity
  return (line) => {
    const match = /^out_time_us=(\d{1,16})$/.exec(line)
    if (!match) return
    const micros = Number(match[1])
    if (!Number.isSafeInteger(micros)) return
    const percent = Math.min(99, Math.floor(micros / (seconds * 1e6) * 100))
    const time = now()
    if (percent <= lastPercent || time - lastUpdate < 250) return
    lastPercent = percent
    lastUpdate = time
    onProgress(percent)
  }
}
