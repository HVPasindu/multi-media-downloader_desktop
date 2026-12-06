import { useSyncExternalStore } from 'react'
import { getActiveDownloadProgress, notifyDownloadStateChanged } from '../../services/downloadsApi.js'

const INTERVAL_MS = 450
const EMPTY = new Map()
const listeners = new Set()
let snapshots = EMPTY
let request = null
let timer = null
let epoch = 0

export function reconcileLiveProgress(previous, rows) {
  const next = new Map()
  for (const row of rows.slice(0, 2)) {
    if (!Number.isSafeInteger(row?.id) || !Number.isSafeInteger(row.attempt) || !Number.isSafeInteger(row.sequence)) continue
    const last = previous.get(row.id)
    if (last && (last.attempt > row.attempt || (last.attempt === row.attempt && last.sequence > row.sequence))) {
      next.set(row.id, last)
      continue
    }
    const same = last?.attempt === row.attempt && last.sequence === row.sequence &&
      last.stalled === row.stalled && last.speed === row.speed && last.eta === row.eta &&
      last.processing?.stage === row.processing?.stage && last.processing?.percent === row.processing?.percent &&
      last.processing?.eta === row.processing?.eta
    next.set(row.id, same ? last : row)
  }
  if (next.size === previous.size && [...next].every(([id, row]) => previous.get(id) === row)) return previous
  return next
}

function publish(next) {
  if (snapshots === next) return
  snapshots = next
  for (const listener of listeners) listener()
}

function poll() {
  if (request || !listeners.size) return
  const generation = epoch
  request = Promise.resolve().then(getActiveDownloadProgress).then((response) => {
    if (generation !== epoch || !listeners.size) return
    if (!response.ok || !response.data?.success || !Array.isArray(response.data.data)) throw Error('Progress unavailable')
    const next = reconcileLiveProgress(snapshots, response.data.data)
    const ended = [...snapshots.keys()].some((id) => !next.has(id))
    publish(next)
    if (ended) notifyDownloadStateChanged()
  }).catch(() => {
    if (generation !== epoch || !listeners.size) return
    publish(reconcileLiveProgress(snapshots, [...snapshots.values()].map((row) =>
      ({ ...row, speed: null, eta: null, stalled: true,
        processing: row.processing ? { ...row.processing, eta: null } : null }))))
  }).finally(() => {
    request = null
    if (listeners.size) timer = setTimeout(poll, generation === epoch ? INTERVAL_MS : 0)
  })
}

function refresh() {
  epoch++
  clearTimeout(timer)
  poll()
}

function subscribe(listener) {
  listeners.add(listener)
  if (listeners.size === 1) {
    window.addEventListener('applan2:download-state-changed', refresh)
    poll()
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size) return
    epoch++
    clearTimeout(timer)
    snapshots = EMPTY
    window.removeEventListener('applan2:download-state-changed', refresh)
  }
}

const disabled = () => () => {}
const getEmpty = () => EMPTY
const getSnapshots = () => snapshots

export function useLiveDownloadProgress(enabled) {
  return useSyncExternalStore(enabled ? subscribe : disabled, enabled ? getSnapshots : getEmpty, getEmpty)
}
