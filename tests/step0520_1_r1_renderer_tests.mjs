import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  setupRendererTestEnvironment,
  createMockWindowApi,
  renderStrict,
  unmountStrict,
  setControlledInputValue,
  clickElement,
  waitForDom
} from './helpers/step0514RendererHarness.mjs'

let rendererEnv
test.after(() => rendererEnv?.window.close())

test('R1-018,019,035 actual Downloader controls use mode-specific plans', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected network request') })
  const env = rendererEnv = await setupRendererTestEnvironment()
  const { default: DownloaderPage } = await import('../src/renderer/src/pages/DownloaderPage.jsx')
  const { MemoryRouter } = await import('react-router-dom')
  const sourceUrl = 'https://www.youtube.com/watch?v=fixture_r1A'
  const mp4Formats = [
    { formatId: '22', height: 720, quality: '720p', audioIncluded: true, fileSize: 80000 },
    { formatId: '18', height: 360, quality: '360p', audioIncluded: true, fileSize: 45000 }
  ]
  const bridge = createMockWindowApi({
    settings: { preferredMp4Quality: 'best' },
    defaultMetadata: {
      id: 'fixture_r1A', mediaItemId: 41, sourceUrl, platform: 'youtube', title: 'R1 offline fixture',
      durationSeconds: 1, thumbnailUrl: null, audioOptions: ['mp3'],
      availableFormats: {
        mp4Qualities: ['720p', '360p'], mp4Formats, audioFormats: [],
        editingMp4: [{ quality: '360p', status: 'provisional', sourceBytes: 45000 }]
      }
    }
  })
  env.window.api = bridge.api
  const { root, container } = await renderStrict(
    env, env.React.createElement(MemoryRouter, null, env.React.createElement(DownloaderPage))
  )
  t.after(async () => {
    await unmountStrict(env, root)
    env.clearTrackedTimers()
  })
  const button = (title) => [...container.querySelectorAll('button')].find((node) =>
    node.textContent.trim() === title || node.firstElementChild?.textContent.trim() === title
  )
  const mediaInput = container.querySelector('input[aria-label="Media link URL"]')
  const mode = (value) => container.querySelector('input[name="video-download-mode"][value="' + value + '"]')
  const download = () => [...container.querySelectorAll('button')].find((node) =>
    node.textContent.trim() === 'Download'
  )
  await setControlledInputValue(env, mediaInput, sourceUrl)
  await clickElement(env, button('Analyze'))
  await waitForDom(env, () => button('360p'))
  assert.equal(mode('editing').checked, true)
  assert.equal(button('720p'), undefined)
  assert.match(button('360p').textContent, /Checked after download/)
  assert.match(button('360p').textContent, /Transfer ~43.9 KB/)

  await clickElement(env, mode('original'))
  await waitForDom(env, () => button('720p'))
  await clickElement(env, button('720p'))
  await clickElement(env, mode('editing'))
  await waitForDom(env, () => container.textContent.includes('Select a resolution for this mode.'))
  assert.equal(button('720p'), undefined)
  assert.equal(download().disabled, true)

  await clickElement(env, button('Best'))
  await waitForDom(env, () => download() && !download().disabled)
  await clickElement(env, download())
  const create = await waitForDom(env, () => bridge.calls.find((entry) =>
    entry.path === '/api/downloads' && entry.method === 'POST'
  ))
  assert.deepEqual(create.body, { mediaItemId: 41, outputFormat: 'mp4', quality: '360p', videoDownloadMode: 'editing' })
  const mp3 = [...container.querySelectorAll('button')].find((node) =>
    node.textContent.includes('MP3') && node.textContent.includes('Audio')
  )
  await clickElement(env, mp3)
  assert.equal(mode('editing'), null)
})

test('R3-PROG-008–012 Recent Downloads and Downloads share processing and actions', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected network request') })
  const env = rendererEnv = await setupRendererTestEnvironment()
  const { default: DownloaderPage } = await import('../src/renderer/src/pages/DownloaderPage.jsx')
  const { default: DownloadsPage } = await import('../src/renderer/src/pages/DownloadsPage.jsx')
  const { MemoryRouter } = await import('react-router-dom')
  const edited = {
    id: 91, status: 'downloading', output_format: 'mp4', video_download_mode: 'editing', quality: '360p',
    progress: 99, total_bytes: 1048576, downloaded_bytes: 1048576,
    processing: { stage: 'converting_video', percent: 65 },
    media: { id: 1, title: 'Editing fixture', platform: 'youtube' }
  }
  const transferring = { ...edited, id: 92, video_download_mode: 'original', progress: 35, processing: null,
    downloaded_bytes: 524288, media: { id: 2, title: 'Transfer fixture', platform: 'youtube' } }
  const bridge = createMockWindowApi({ jobs: [edited, transferring] })
  env.window.api = bridge.api
  try {
    for (const Page of [DownloaderPage, DownloadsPage]) {
      const { root, container } = await renderStrict(env,
        env.React.createElement(MemoryRouter, null, env.React.createElement(Page)))
      try {
        const meter = await waitForDom(env, () => container.querySelector('progress[aria-label="Converting video"]'))
        assert.equal(meter.value, 65)
        assert.match(meter.parentElement.textContent, /Download finished.*1 MB/)
        assert.match(meter.parentElement.textContent, /Converting video.*65%/)
        assert.doesNotMatch(meter.parentElement.textContent, /99%|Estimated time/)
        assert.equal(container.querySelectorAll('button[title="Pause download"]').length, 1)
        assert.equal(container.querySelectorAll('button[title="Cancel download"]').length, 2)
        if (Page === DownloaderPage) {
          const started = performance.now()
          bridge.state.jobs[0] = { ...edited, status: 'completed', progress: 100, processing: null,
            file: { file_size: 2097152 } }
          await waitForDom(env, () => {
            assert.ok(!container.contains(meter), 'Recent Downloads has observed completion')
            assert.match(container.textContent, /2 MB/, 'Recent Downloads displays final file size')
            return true
          }, { timeoutMs: 6000 })
          console.log(JSON.stringify({ stage: 'renderer_completion_observation', ms: Math.round(performance.now() - started) }))
          bridge.state.jobs[0] = edited
        }
      } finally {
        await unmountStrict(env, root)
      }
    }
  } finally {
    env.clearTrackedTimers()
  }
})

test('C-UI active pages use authoritative bytes, speed, ETA and stage instead of job percent', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected network request') })
  const env = rendererEnv = await setupRendererTestEnvironment()
  const { default: DownloaderPage } = await import('../src/renderer/src/pages/DownloaderPage.jsx')
  const { default: DownloadsPage } = await import('../src/renderer/src/pages/DownloadsPage.jsx')
  const { MemoryRouter } = await import('react-router-dom')
  const { reconcileLiveProgress } = await import('../src/renderer/src/coreModules/liveProgress/useLiveDownloadProgress.js')
  const active = { id: 87, status: 'downloading', output_format: 'mp4', video_download_mode: 'original',
    progress: 10, quality: '720p', downloaded_bytes: 85 * 1048576, total_bytes: 273049190,
    media: { id: 1, title: 'Live fixture', platform: 'youtube' } }
  const base = { id: 87, attempt: 1, sequence: 1, stage: 'downloading', bytes: active.downloaded_bytes,
    total: active.total_bytes, confidence: 'exact', percent: 32.6, finished: false, speed: 8598323,
    eta: 22, age: 0, stalled: false, processing: null }
  assert.equal(reconcileLiveProgress(new Map([[87, base]]), [{ ...base, sequence: 0 }]).get(87), base)
  const delays = []
  for (const Page of [DownloaderPage, DownloadsPage]) {
    const bridge = createMockWindowApi({ jobs: [active] })
    const request = bridge.api.request
    let snapshot = base
    let reads = 0
    let unavailable = false
    env.window.api = { ...bridge.api, request: (args) => {
      if (args.path !== '/api/downloads/progress') return request(args)
      reads++
      if (unavailable) return Promise.resolve({ ok: false })
      return Promise.resolve({ ok: true, data: { success: true, data: [snapshot] } })
    } }
    const { root, container } = await renderStrict(env,
      env.React.createElement(MemoryRouter, null, env.React.createElement(Page)))
    try {
      const meter = await waitForDom(env, () => {
        const node = container.querySelector('progress[aria-label="Network transfer"]')
        return node?.value === 32.6 && node
      })
      assert.match(meter.parentElement.textContent, /85 MB \/ 260.4 MB/)
      assert.match(meter.parentElement.textContent, /8.2 MB\/s/)
      assert.match(meter.parentElement.textContent, /22 seconds remaining/)
      assert.doesNotMatch(meter.parentElement.textContent, /10%/)
      for (let id = 2; id <= 4; id++) {
        const start = performance.now()
        snapshot = { ...base, sequence: id, percent: 32 + id }
        await waitForDom(env, () => meter.value === 32 + id)
        delays.push(Math.round(performance.now() - start))
      }
      unavailable = true
      await waitForDom(env, () => meter.parentElement.textContent.includes('Waiting for transfer'))
      assert.equal(meter.value, 36)
      assert.doesNotMatch(meter.parentElement.textContent, /MB\/s|seconds remaining/)
      unavailable = false
      snapshot = { ...base, sequence: 5, total: null, percent: null, speed: null, eta: null }
      await waitForDom(env, () => meter.position === -1)
      assert.match(meter.parentElement.textContent, /Total size unavailable/)
      snapshot = { ...base, sequence: 6, finished: true, stage: 'merging', percent: 100, eta: null }
      await waitForDom(env, () => container.querySelector('progress[aria-label="Merging streams"]'))
      assert.equal(container.querySelectorAll('button[title="Pause download"]').length, 0)
      assert.equal(container.querySelectorAll('button[title="Cancel download"]').length, 1)
      assert.ok(reads >= 6)
    } finally {
      await unmountStrict(env, root)
      env.clearTrackedTimers()
    }
  }
  console.log(JSON.stringify({ stage: 'mock_snapshot_to_render', delays }))
})

test('C1-THEME both actual pages use the active appearance variables for all meter states', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected network request') })
  const env = rendererEnv = await setupRendererTestEnvironment()
  const { default: DownloaderPage } = await import('../src/renderer/src/pages/DownloaderPage.jsx')
  const { default: DownloadsPage } = await import('../src/renderer/src/pages/DownloadsPage.jsx')
  const { MemoryRouter } = await import('react-router-dom')
  const { withLiveProgress } = await import('../src/renderer/src/coreModules/liveProgress/LiveTransferProgress.jsx')
  const { normalizeDownloadJob } = await import('../src/renderer/src/utils/downloadPresentation.js')
  const {
    THEME_PRESETS, BACKGROUND_PRESETS, setPresetTheme, setCustomTheme,
    setBackgroundPreset, setCustomBackgroundHex, deriveBackgroundPalette
  } = await import('../src/renderer/src/utils/appearanceTheme.js')
  const css = await readFile(new URL('../src/renderer/src/styles/theme.css', import.meta.url), 'utf8')
  assert.match(css, /\.download-progress-bar::-webkit-progress-bar\s*\{\s*background: var\(--app-surface-deep\)/)
  assert.match(css, /\.download-progress-bar::-webkit-progress-value[^}]*linear-gradient\(90deg, var\(--theme-primary\), var\(--theme-secondary-accent\)\)/)
  const unknownStyle = css.match(/\.download-progress-bar:indeterminate::-webkit-progress-bar\s*\{([^}]+)\}/)?.[1]
  assert.match(unknownStyle, /repeating-linear-gradient[^;]*--theme-secondary-accent/)
  assert.doesNotMatch(unknownStyle, /animation|transition/)
  assert.match(css, /@media \(forced-colors: active\)\s*\{\s*\.download-progress-bar\s*\{\s*appearance: auto/)

  const active = { id: 88, status: 'downloading', output_format: 'mp4', video_download_mode: 'editing',
    quality: '360p', progress: 45, downloaded_bytes: 183100000, total_bytes: 277900000,
    media: { id: 1, title: 'Theme fixture', platform: 'youtube' } }
  const processingJob = { ...active, id: 89, status: 'downloading', progress: 99 }
  const pausedBytes = Math.round(47.2 * 1048576)
  const pausedTotal = Math.round(616.6 * 1048576)
  const paused = { ...active, id: 90, status: 'paused', progress: 0, downloaded_bytes: pausedBytes,
    total_bytes: pausedTotal, retainedTransfer: { bytes: pausedBytes, total: pausedTotal, confidence: 'exact' } }
  const obsolete = { attempt: 8, stage: 'downloading', total: pausedTotal, bytes: pausedBytes + 100, speed: 9000, eta: 11 }
  assert.equal(withLiveProgress(normalizeDownloadJob(paused), obsolete).live.stage, 'paused')
  const legacy = { ...paused, retainedTransfer: { ...paused.retainedTransfer, attempt: 8 } }
  assert.equal(withLiveProgress(normalizeDownloadJob({ ...legacy, status: 'downloading' }), obsolete).live.stage, 'restoring')
  const waiting = withLiveProgress(normalizeDownloadJob({ ...paused, status: 'interrupted' }), obsolete).live
  assert.deepEqual({ stage: waiting.stage, percent: waiting.percent, eta: waiting.eta },
    { stage: 'interrupted', percent: 7.7, eta: undefined })
  assert.equal(withLiveProgress(normalizeDownloadJob({ ...paused, status: 'interrupted', retainedTransfer: null }), obsolete)
    .live.total, null)
  const frozen = { id: 88, attempt: 10, sequence: 1, stage: 'downloading', bytes: active.downloaded_bytes,
    total: active.total_bytes, confidence: 'exact', percent: 65.9, finished: false, speed: 3000000, eta: 32 }
  let transfer = frozen
  const bridge = createMockWindowApi({ jobs: [active, processingJob, paused] })
  let processingStage = 'converting_video'
  let sequence = 1
  env.window.api = { ...bridge.api, request: (args) => args.path === '/api/downloads/progress'
    ? Promise.resolve({ ok: true, data: { success: true, data: [
      transfer,
      { ...transfer, id: 89, sequence, finished: true, stage: processingStage, percent: 100, speed: null, eta: null,
        processing: { stage: processingStage, percent: processingStage === 'converting_video' ? 50 : null } }
    ] } })
    : bridge.api.request(args) }

  for (const Page of [DownloaderPage, DownloadsPage]) {
    processingStage = 'converting_video'
    processingJob.output_format = 'mp4'
    processingJob.video_download_mode = 'editing'
    sequence++
    transfer = frozen
    const { root, container } = await renderStrict(env,
      env.React.createElement(MemoryRouter, null, env.React.createElement(Page)))
    try {
      const meter = (name) => container.querySelector(`progress.download-progress-bar[aria-label="${name}"]`)
      const live = await waitForDom(env, () => meter('Network transfer')?.value === 65.9 && meter('Network transfer'))
      const editing = await waitForDom(env, () => meter('Converting video'))
      assert.equal(editing.value, 50)
      const fallback = meter('Download progress')
      assert.equal(fallback.value, 7.7)
      assert.match(fallback.parentElement.textContent, /Paused/)
      assert.match(fallback.parentElement.textContent, /47\.2 MB \/ 616\.6 MB.*7\.7%.*0 KB\/s/)
      assert.doesNotMatch(fallback.parentElement.textContent, /remaining/)
      assert.equal(live.max, 100)
      const style = env.window.document.documentElement.style
      const metrics = live.parentElement.textContent
      for (const preset of THEME_PRESETS) {
        setPresetTheme(preset.id)
        assert.equal(style.getPropertyValue('--theme-primary'), preset.primary)
        assert.equal(style.getPropertyValue('--theme-secondary-accent'), preset.secondary)
        assert.equal(meter('Network transfer'), live)
        assert.equal(meter('Converting video'), editing)
        assert.equal(live.parentElement.textContent, metrics)
      }
      for (const bg of BACKGROUND_PRESETS) {
        setBackgroundPreset(bg.id)
        assert.equal(style.getPropertyValue('--app-surface-deep'),
          deriveBackgroundPalette(bg.isDark ? 'dark' : 'light', bg.id).surfaceDeep)
      }
      setCustomBackgroundHex('#F3E8D5')
      setCustomTheme('#3675A8')
      assert.equal(style.getPropertyValue('--theme-primary'), '#3675A8')
      assert.equal(style.getPropertyValue('--app-surface-deep'), deriveBackgroundPalette('custom', null, '#F3E8D5').surfaceDeep)
      assert.equal(meter('Network transfer'), live)
      assert.equal(meter('Converting video'), editing)
      processingJob.video_download_mode = 'original'
      processingStage = 'merging'
      sequence++
      assert.equal((await waitForDom(env, () => meter('Merging streams'))).position, -1)
      processingJob.output_format = 'mp3'
      processingStage = 'converting_audio'
      sequence++
      assert.equal((await waitForDom(env, () => meter('Converting audio'))).position, -1)
      assert.equal(meter('Network transfer').value, 65.9)

      setPresetTheme('golden')
      transfer = { ...frozen, sequence: 2, bytes: 65435904, total: null, percent: null,
        confidence: 'unknown', speed: 7235174, eta: null }
      await waitForDom(env, () => live.position === -1)
      assert.match(live.parentElement.textContent, /62\.4 MB downloaded.*6\.9 MB\/s.*Total size unavailable/)
      const unknownText = live.parentElement.textContent
      const requestCount = bridge.calls.length
      setPresetTheme('ocean-blue')
      setCustomBackgroundHex('#101316')
      setCustomTheme('#FFFFFF')
      assert.equal(live.parentElement.textContent, unknownText)
      assert.equal(bridge.calls.length, requestCount)
      assert.equal(style.getPropertyValue('--theme-primary'), '#FFFFFF')

      transfer = { ...transfer, sequence: 3, total: 422454188, percent: 15.5, confidence: 'estimated', eta: 49 }
      await waitForDom(env, () => live.value === 15.5)
      assert.match(live.parentElement.textContent, /62\.4 MB \/ ~402\.9 MB.*~15\.5%.*6\.9 MB\/s.*~49 seconds remaining/)
      assert.doesNotMatch(live.parentElement.textContent, /~~/)
      const estimateText = live.parentElement.textContent
      setPresetTheme('golden')
      setCustomTheme('#000000')
      assert.equal(live.parentElement.textContent, estimateText)

      transfer = { ...transfer, sequence: 4, total: 436239360, percent: 15, confidence: 'exact', eta: 52 }
      await waitForDom(env, () => live.value === 15)
      assert.match(live.parentElement.textContent, /62\.4 MB \/ 416 MB.*15%.*6\.9 MB\/s/)
      assert.equal(bridge.calls.some(({ method, path }) => method === 'POST' && /analyze|downloads/.test(path)), false)
    } finally {
      await unmountStrict(env, root)
      env.clearTrackedTimers()
    }
  }
})
