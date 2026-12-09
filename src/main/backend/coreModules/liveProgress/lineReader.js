export const MAX_OUTPUT_LINE = 64 * 1024

// The Node stream decodes UTF-8 across chunks before calling this reader.
export function createLineReader(onLine) {
  let pending = ''
  let oversized = false
  function finish() {
    if (!oversized && pending) onLine(pending)
    pending = ''
    oversized = false
  }
  return {
    push(chunk) {
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf('\n', start)
        const end = newline < 0 ? chunk.length : newline
        if (!oversized && pending.length + end - start <= MAX_OUTPUT_LINE) {
          pending += chunk.slice(start, end)
        } else {
          oversized = true
          pending = ''
        }
        if (newline < 0) break
        finish()
        start = newline + 1
      }
    },
    finish
  }
}
