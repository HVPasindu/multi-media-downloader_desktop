import assert from 'node:assert/strict'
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
