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

test('R1-018,019,035 actual Downloader controls use mode-specific plans', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected network request') })
  const env = await setupRendererTestEnvironment()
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
    env.window.close()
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
