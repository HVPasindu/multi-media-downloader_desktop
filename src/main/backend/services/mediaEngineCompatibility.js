import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export function inspectEngineDiagnostics(stderr, platform) {
  const text = typeof stderr === 'string' ? stderr : ''
  const youtube = platform === 'youtube' || /\[youtube(?::[a-z_-]+)?\]/i.test(text)
  return {
    solverFailed: youtube && /addOnDisposeCallback is not a function|(?:signature|n challenge) solving failed/i.test(text),
    formatsMayBeMissing: youtube && /some formats may be missing/i.test(text),
    formatUnavailable: /requested format is not available|no video formats found/i.test(text)
  }
}

export async function getAnalysisToolchainIdentity(executable, jsRuntimeOption) {
  const runtime = jsRuntimeOption?.startsWith('node:') ? jsRuntimeOption.slice(5) : null
  if (typeof executable !== 'string' || !isAbsolute(executable) || !runtime || !isAbsolute(runtime)) {
    return null
  }
  const paths = [executable, runtime]
  const files = await Promise.all(paths.map((path) => lstat(path, { bigint: true }).catch(() => null)))
  if (files.some((f) => !f?.isFile() || f.isSymbolicLink())) return null
  return JSON.stringify(files.map((f, index) =>
    [paths[index], f.dev, f.ino, f.size, f.mtimeNs, f.ctimeNs].map(String)
  ))
}
