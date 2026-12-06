import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  stat,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Sequelize } from 'sequelize'
import { describeTransfer } from '../src/main/backend/coreModules/downloadOptimization/transferPolicy.js'
import { createProgressCheckpoint } from '../src/main/backend/coreModules/liveProgress/progressCheckpoint.js'
import {
  MAX_TRANSFER_CHECKPOINT_BYTES,
  captureTransferCheckpoint,
  getRetainedTransfer,
  hasChangedTransferDestination,
  matchesEarlyTransferFiles,
  readTransferCheckpoint,
  reconcileTransferCheckpoint,
  withholdTransferCheckpoint
} from '../src/main/backend/coreModules/liveProgress/transferContinuity.js'
import {
  DOWNLOAD_ERROR_CODES,
  isTransientNetworkError
} from '../src/main/backend/services/downloadErrorService.js'
import { createTransferProgress } from '../src/main/backend/coreModules/liveProgress/transferProgress.js'
import { platformRegistry } from '../src/main/backend/providers/platformRegistry/platformRegistry.js'
import { runMigrations } from '../src/main/backend/migrations/index.js'
import { initializeModels } from '../src/main/backend/models/index.js'
import {
  cleanupJobTemporaryFiles,
  isPartialDownloadResumable,
  prepareJobTemporaryWorkspace,
  verifyJobPartialDownload
} from '../src/main/backend/services/downloadCleanupService.js'

const execFileAsync = promisify(execFile)
const scope = process.env.APPLAN2_C3_WORKSPACE || 'STEP_0520_1_R4_PHASE_C3_2_RECOVERY_RELIABILITY_TEST_WORKSPACE'
assert.match(scope, /^STEP_0520_1_R4_PHASE_(?:C3_[23]|D1?)_[A-Z_]+_TEST_WORKSPACE$/)
const root = resolve('dist-store', scope)
const fixture = join(root, 'media', 'compatible-avc [job-26].mp4')
const tools = Object.fromEntries(
  ['yt-dlp', 'node', 'ffmpeg', 'ffprobe'].map((tool) => [
    tool,
    resolve('resources/bin/win32-x64', tool + '.exe')
  ])
)
const mode = process.argv[2]
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

async function runUiAndAppearanceVerification() {
  const { default: test } = await import('node:test')
  const {
    setupRendererTestEnvironment,
    createMockWindowApi,
    renderStrict,
    unmountStrict,
    waitForDom
  } = await import('./helpers/step0514RendererHarness.mjs')
  let rendererEnv
  try {
    const env = (rendererEnv = await setupRendererTestEnvironment())
    const { default: DownloaderPage } = await import('../src/renderer/src/pages/DownloaderPage.jsx')
    const { default: DownloadsPage } = await import('../src/renderer/src/pages/DownloadsPage.jsx')
    const { MemoryRouter } = await import('react-router-dom')
    const {
      THEME_PRESETS,
      BACKGROUND_PRESETS,
      setPresetTheme,
      setCustomTheme,
      setBackgroundPreset,
      setCustomBackgroundHex,
      deriveBackgroundPalette
    } = await import('../src/renderer/src/utils/appearanceTheme.js')
    const activeSplit = {
      id: 201,
      status: 'downloading',
      output_format: 'mp4',
      video_download_mode: 'editing',
      quality: '360p',
      progress: 50,
      downloaded_bytes: 5000,
      total_bytes: 10000,
      media: { id: 1, title: 'Split Video+Audio', platform: 'youtube' }
    }
    const repeatedPausedMp3 = {
      id: 202,
      status: 'paused',
      output_format: 'mp3',
      audio_bitrate_kbps: 192,
      progress: 0,
      downloaded_bytes: 4000,
      total_bytes: 15000,
      retainedTransfer: { bytes: 4000, total: 15000, confidence: 'exact' },
      media: { id: 2, title: 'Repeated Pause MP3', platform: 'youtube' }
    }
    const earlyOffline = {
      id: 203,
      status: 'interrupted',
      output_format: 'mp4',
      video_download_mode: 'original',
      quality: '360p',
      progress: 0,
      downloaded_bytes: 4000,
      total_bytes: 45000,
      retainedTransfer: { bytes: 4000, total: 45000, confidence: 'exact' },
      media: { id: 3, title: 'Early Offline MP4', platform: 'facebook' }
    }
    const restoringQueued = {
      id: 204,
      status: 'queued',
      displayStatus: 'resuming',
      output_format: 'mp4',
      video_download_mode: 'original',
      quality: '360p',
      progress: 0,
      downloaded_bytes: 4000,
      total_bytes: 45000,
      retainedTransfer: { bytes: 4000, total: 45000, confidence: 'estimated' },
      media: { id: 4, title: 'Restoring MP4', platform: 'instagram' }
    }
    const ambiguousPaused = {
      id: 205,
      status: 'paused',
      output_format: 'mp3',
      audio_bitrate_kbps: 320,
      progress: 0,
      downloaded_bytes: 5000,
      total_bytes: null,
      retainedTransfer: { bytes: 5000, total: null, confidence: 'unknown' },
      media: { id: 5, title: 'Unknown Total MP3', platform: 'twitter' }
    }
    const finalizingEditing = {
      id: 206,
      status: 'downloading',
      output_format: 'mp4',
      video_download_mode: 'editing',
      quality: '360p',
      progress: 99,
      downloaded_bytes: 45000,
      total_bytes: 45000,
      processing: { stage: 'converting_video', percent: 65 },
      media: { id: 6, title: 'Finalizing Job', platform: 'tiktok' }
    }

    let snapshot = {
      id: 201,
      attempt: 1,
      sequence: 1,
      stage: 'downloading',
      bytes: 6000,
      total: 10000,
      confidence: 'exact',
      percent: 60,
      finished: false,
      speed: null,
      eta: null,
      age: 0,
      stalled: false,
      processing: null
    }
    let processingSnapshot = {
      id: 206,
      attempt: 1,
      sequence: 1,
      stage: 'converting_video',
      bytes: 45000,
      total: 45000,
      confidence: 'exact',
      percent: 100,
      finished: true,
      speed: null,
      eta: null,
      age: 0,
      stalled: false,
      processing: { stage: 'converting_video', percent: 65, eta: 8 }
    }

    const viewJobs = [
      activeSplit,
      repeatedPausedMp3,
      earlyOffline,
      restoringQueued,
      finalizingEditing
    ]
    const viewResults = []
    for (const [label, Page] of [
      ['Recent Downloads', DownloaderPage],
      ['Downloads Manager', DownloadsPage]
    ]) {
      snapshot = { ...snapshot, sequence: 1, bytes: 6000, percent: 60, speed: null, eta: null }
      processingSnapshot = { ...processingSnapshot, sequence: 1,
        processing: { stage: 'converting_video', percent: 65, eta: 8 } }
      const bridge = createMockWindowApi({
        jobs: label === 'Recent Downloads' ? viewJobs : [...viewJobs, ambiguousPaused]
      })
      const polledUrls = []
      env.window.api = {
        ...bridge.api,
        request: (args) => {
          polledUrls.push(`${args.method || 'GET'} ${args.path}`)
          if (args.path === '/api/downloads/progress') {
            return Promise.resolve({
              ok: true,
              data: { success: true, data: [snapshot, processingSnapshot] }
            })
          }
          return bridge.api.request(args)
        }
      }
      const { root: reactRoot, container } = await renderStrict(
        env,
        env.React.createElement(MemoryRouter, null, env.React.createElement(Page))
      )
      try {
        const liveMeter = await waitForDom(env, () => {
          const el = container.querySelector(
            'progress.download-progress-bar[aria-label="Network transfer"]'
          )
          return el?.value === 60 && el
        })
        const convMeter = await waitForDom(env, () =>
          container.querySelector('progress.download-progress-bar[aria-label="Converting video"]')
        )
        assert.equal(convMeter.value, 65)
        assert.match(convMeter.parentElement.textContent, /~8 seconds remaining in processing/)
        processingSnapshot = { ...processingSnapshot, sequence: 2,
          processing: { stage: 'converting_video', percent: 65 } }
        await waitForDom(env, () => !/remaining in processing/.test(convMeter.parentElement.textContent))
        processingSnapshot = { ...processingSnapshot, sequence: 3,
          processing: { stage: 'waiting_for_processing', percent: null } }
        await waitForDom(env, () => convMeter.getAttribute('aria-label') === 'Waiting for processing resources')
        assert.equal(convMeter.hasAttribute('value'), false)
        assert.doesNotMatch(convMeter.parentElement.textContent, /remaining|KB\/s|MB\/s/)
        assert.match(convMeter.parentElement.textContent, /Download finished/)
        processingSnapshot = { ...processingSnapshot, sequence: 4,
          processing: { stage: 'converting_video', percent: 65 } }
        await waitForDom(env, () => convMeter.value === 65)

        const textSnapshotBefore = container.textContent
        assert.match(textSnapshotBefore, /26\.7%/)
        assert.match(textSnapshotBefore, /8\.9%/)
        assert.match(textSnapshotBefore, /~8\.9%/)
        assert.match(textSnapshotBefore, /Waiting for connection/)
        assert.match(textSnapshotBefore, /Restoring download/)
        assert.doesNotMatch(
          container.querySelectorAll('progress[aria-label="Download progress"]')[0]?.parentElement
            ?.textContent || '',
          /remaining/
        )

        // Advance active split stream to 7000 / 10000 (70%, 1000 B/s -> 3 seconds remaining)
        snapshot = {
          ...snapshot,
          sequence: 2,
          bytes: 7000,
          percent: 70,
          speed: 1000,
          eta: 3
        }
        await waitForDom(env, () => liveMeter.value === 70)
        assert.match(liveMeter.parentElement.textContent, /70%/)
        assert.match(liveMeter.parentElement.textContent, /3 seconds remaining/)

        // Switch ALL 6 accent presets, ALL 8 background presets, and custom dark/light colors while meters are mounted
        const callsBeforeThemes = bridge.calls.length
        const style = env.window.document.documentElement.style
        const activeTextBeforeTheme = liveMeter.parentElement.textContent
        const progressValuesBeforeTheme = [
          ...container.querySelectorAll('progress.download-progress-bar')
        ].map((el) => el.getAttribute('value'))

        for (const preset of THEME_PRESETS) {
          setPresetTheme(preset.id)
          assert.equal(style.getPropertyValue('--theme-primary'), preset.primary)
          assert.equal(style.getPropertyValue('--theme-secondary-accent'), preset.secondary)
          assert.equal(liveMeter.parentElement.textContent, activeTextBeforeTheme)
        }
        for (const bg of BACKGROUND_PRESETS) {
          setBackgroundPreset(bg.id)
          assert.equal(
            style.getPropertyValue('--app-surface-deep'),
            deriveBackgroundPalette(bg.isDark ? 'dark' : 'light', bg.id).surfaceDeep
          )
          assert.equal(liveMeter.parentElement.textContent, activeTextBeforeTheme)
        }
        for (const [bgHex, accentHex] of [
          ['#101316', '#FFFFFF'],
          ['#F3E8D5', '#3675A8']
        ]) {
          setCustomBackgroundHex(bgHex)
          setCustomTheme(accentHex)
          assert.equal(style.getPropertyValue('--theme-primary'), accentHex)
          assert.equal(
            style.getPropertyValue('--app-surface-deep'),
            deriveBackgroundPalette('custom', null, bgHex).surfaceDeep
          )
          assert.equal(liveMeter.parentElement.textContent, activeTextBeforeTheme)
        }

        const progressValuesAfterTheme = [
          ...container.querySelectorAll('progress.download-progress-bar')
        ].map((el) => el.getAttribute('value'))
        assert.deepEqual(progressValuesAfterTheme, progressValuesBeforeTheme)
        assert.equal(
          bridge.calls.length,
          callsBeforeThemes,
          'Theme changes must not trigger API writes'
        )
        assert.equal(
          polledUrls.some((u) => /^POST /.test(u) || /\/api\/downloads\/\d+/.test(u)),
          false,
          'No per-row polling or mutation POSTs permitted'
        )
        viewResults.push({
          view: label,
          presetsChecked: THEME_PRESETS.length,
          backgroundsChecked: BACKGROUND_PRESETS.length,
          meters: progressValuesAfterTheme.slice(0, 5),
          ambiguousRowRendered:
            label === 'Downloads Manager' ? /4\.9 KB downloaded/.test(container.textContent) : null
        })
      } finally {
        await unmountStrict(env, reactRoot)
        env.clearTrackedTimers()
      }
    }
    assert.deepEqual(viewResults[0].meters, viewResults[1].meters)
    assert.equal(viewResults[1].ambiguousRowRendered, true)
    const advancedPause = {
      ...repeatedPausedMp3,
      downloaded_bytes: 4500,
      retainedTransfer: { bytes: 4500, total: 15000, confidence: 'exact' }
    }
    for (const [label, Page] of [
      ['Recent Downloads', DownloaderPage],
      ['Downloads Manager', DownloadsPage]
    ]) {
      env.window.api = createMockWindowApi({
        jobs: [advancedPause, ambiguousPaused, earlyOffline, restoringQueued, finalizingEditing, activeSplit]
      }).api
      const { root: reactRoot, container } = await renderStrict(
        env, env.React.createElement(MemoryRouter, null, env.React.createElement(Page))
      )
      try {
        await waitForDom(env, () => /4\.9 KB downloaded/.test(container.textContent))
        assert.match(container.textContent, /30%/)
        const unknown = [...container.querySelectorAll('progress')].find((meter) =>
          /4\.9 KB downloaded/.test(meter.parentElement.textContent))
        assert.ok(unknown)
        assert.equal(unknown.hasAttribute('value'), false)
        assert.doesNotMatch(unknown.parentElement.textContent, /remaining/)
        if (label === 'Recent Downloads') assert.doesNotMatch(container.textContent, /Split Video\+Audio/)
      } finally {
        await unmountStrict(env, reactRoot)
        env.clearTrackedTimers()
      }
    }
    console.log(JSON.stringify({ stage: 'c32_ui_appearance', viewResults }))
    void test
  } finally {
    rendererEnv?.window.close()
  }
}

export async function createManagedEnv(workspace, { verifyPartial, availableThreads } = {}) {
  await mkdir(workspace, { recursive: true })
  const storage = join(workspace, 'isolated.sqlite')
  const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false })
  const runtime = {
    sequelize,
    workspace,
    tools,
    observed: new Map(),
    analyzerCalls: 0,
    cleanupCalls: 0,
    isOnline: true,
    spawn: null,
    probe: null,
    failure: null,
    gracefullyInterrupt: null,
    verifyPartial
  }
  globalThis.c32Managed = runtime
  const stub = {
    '../config/database.js': 'export const getDatabase=()=>globalThis.c32Managed.sequelize',
    './downloadPathService.js':
      'export const getDefaultDownloadPath=()=>globalThis.c32Managed.workspace;' +
      'export const resolveValidatedDownloadPath=getDefaultDownloadPath',
    './executablePathService.js': `
      const {tools}=globalThis.c32Managed;
      export const resolveYtDlpPath=()=>tools['yt-dlp'],resolveJavaScriptRuntimePath=()=>tools.node,
        resolveFFmpegPath=()=>tools.ffmpeg,resolveFFprobePath=()=>tools.ffprobe,
        resolveJavaScriptRuntimeOption=()=>'node',resolveFFmpegLocationDirectory=()=>null`,
    './processInterruptionService.js':
      'export const resolveCtrlBreakHelperPath=()=>"process-double";' +
      'export async function gracefullyInterruptProcess(entry){' +
      'const interrupt=globalThis.c32Managed.gracefullyInterrupt;' +
      'if(interrupt) return interrupt(entry);entry.childProcess.emit("close",1,"SIGTERM");return {success:true}};' +
      'export async function terminateProcessTree(entry){entry?.childProcess?.emit("close",1,"SIGTERM");return {success:true}}',
    electron: 'export const app={}; export const net={};'
  }
  const childShim =
    'const r=globalThis.c32Managed; export const spawn=(...args)=>r.spawn(...args);' +
    'export function execFile(){throw Error("Unexpected native process")};' +
    "execFile[Symbol.for('nodejs.util.promisify.custom')]=(...args)=>r.probe(...args)"
  const hooks = registerHooks({
    resolve(id, ctx, next) {
      if (Number.isSafeInteger(availableThreads) && availableThreads > 0 && id === 'node:os' &&
          ctx.parentURL?.endsWith('/downloadService.js')) {
        return { url: 'data:text/javascript,export const availableParallelism=()=>'+availableThreads, shortCircuit: true }
      }
      const overrideVerification = verifyPartial && id === './downloadCleanupService.js' &&
        ctx.parentURL?.endsWith('/downloadService.js')
      if (overrideVerification) {
        const actual = new URL('../src/main/backend/services/downloadCleanupService.js', import.meta.url)
        const source = 'export * from ' + JSON.stringify(actual.href) +
          '; export const verifyJobPartialDownload=async (...args)=>globalThis.c32Managed.verifyPartial(...args)'
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
      }
      const source =
        id === 'node:child_process' && ctx.parentURL?.endsWith('/downloadService.js')
          ? childShim
          : stub[id]
      return source
        ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
        : next(id, ctx)
    }
  })
  let service, recovery, network, analyzer, cleanup, queue, retry, controller, models
  try {
    service = await import('../src/main/backend/services/downloadService.js')
    recovery = await import('../src/main/backend/services/downloadRecoveryService.js')
    network = await import('../src/main/backend/services/networkRecoveryService.js')
    analyzer = await import('../src/main/backend/services/mediaAnalyzerService.js')
    cleanup = await import('../src/main/backend/services/downloadCleanupService.js')
    queue = await import('../src/main/backend/services/downloadQueueService.js')
    retry = await import('../src/main/backend/services/downloadRetryService.js')
    controller = await import('../src/main/backend/controllers/downloadController.js')
    await runMigrations(sequelize)
    models = initializeModels(sequelize)
  } finally {
    hooks.deregister()
  }
  network.setConnectivityCheckerForTesting(async () => runtime.isOnline)
  return {
    sequelize,
    runtime,
    models,
    service,
    recovery,
    network,
    analyzer,
    cleanup,
    queue,
    retry,
    controller,
    async close() {
      analyzer.resetAnalyzerForTesting()
      cleanup.resetCleanupHandlerForTesting()
      network.resetNetworkMonitoringForTesting()
      queue.resetQueueForTesting()
      recovery.resetRecoveryTrackingForTesting()
      retry.clearRetryJobTracking()
      service.resetExecutionHooksForTesting()
      await sequelize.close()
    }
  }
}

async function runCrashChild(subcmd, dbDir, arg) {
  const { default: dns } = await import('node:dns')
  const actualLookup = dns.promises.lookup
  dns.promises.lookup = async () => [{ address: '93.184.216.34', family: 4 }]
  const workspace = join(root, dbDir)
  const env = await createManagedEnv(workspace)
  const { DownloadJob, MediaItem } = env.models
  const queuedUrls = [
    ['youtube', 'https://www.youtube.com/watch?v=c32crash01'],
    ['facebook', 'https://www.facebook.com/watch/?v=991002'],
    ['instagram', 'https://www.instagram.com/reel/C32Crash03/'],
    ['tiktok', 'https://www.tiktok.com/@c32/video/991004'],
    ['twitter', 'https://x.com/c32/status/991005']
  ]
  const calls = []
  env.analyzer.setAnalyzerForTesting(async (input) => {
    const provider = queuedUrls.find(([, u]) => u === input)?.[0] || 'youtube'
    calls.push(provider)
    const combined = provider === 'facebook' || provider === 'tiktok'
    const protocol =
      { instagram: 'http_dash_segments', tiktok: 'm3u8_native', twitter: 'm3u8' }[provider] ??
      'https'
    const formats = [
      {
        format_id: 'v',
        ext: 'mp4',
        width: 640,
        height: 360,
        protocol,
        dynamic_range: 'SDR',
        vcodec: 'avc1.640028',
        acodec: combined ? 'mp4a.40.2' : 'none',
        ...(provider === 'facebook'
          ? { filesize_approx: 45000 }
          : { filesize: combined ? 45000 : 30000 })
      }
    ]
    if (!combined) {
      formats.push({
        format_id: 'a',
        ext: 'm4a',
        protocol: 'https',
        vcodec: 'none',
        acodec: 'mp4a.40.2',
        filesize: 15000
      })
    }
    return env.analyzer.parseMediaMetadata(
      { id: 'crashfix', title: 'Owned crash fixture', duration: 1, formats },
      provider,
      input
    )
  })
  env.cleanup.setCleanupHandlerForTesting(() => ({ success: true }))
  env.runtime.probe = async (_exe, args) => {
    const audio = args.at(-1).endsWith('.mp3')
    return {
      stdout: JSON.stringify({
        format: { format_name: audio ? 'mp3' : 'mov,mp4', duration: '1.0' },
        streams: [
          { index: 0, codec_type: 'audio', codec_name: audio ? 'mp3' : 'aac', profile: 'LC' },
          ...(audio
            ? []
            : [
                {
                  index: 1,
                  codec_type: 'video',
                  codec_name: 'h264',
                  profile: 'High',
                  width: 640,
                  height: 360,
                  pix_fmt: 'yuv420p'
                }
              ])
        ]
      })
    }
  }
  env.runtime.spawn = (_helper, args) => {
    const running = new EventEmitter()
    running.stdout = new PassThrough()
    running.stderr = new PassThrough()
    setImmediate(async () => {
      try {
        running.stdout.write('APPLAN2_PID:17\nAPPLAN2_PGID:17\n')
        if (args[1] === tools.ffmpeg) {
          await copyFile(fixture, args.at(-1), 1)
          running.emit('close', 0, null)
          return
        }
        const marker = args[args.indexOf('-o') + 1].match(/\[job-(\d+)\]/)
        const audio = args.includes('--extract-audio') || args.includes('-x')
        const url = args.at(-1)
        const provider = queuedUrls.find(([, u]) => u === url)?.[0] || 'youtube'
        const combined = !audio && (provider === 'facebook' || provider === 'tiktok')
        const file = join(
          args[args.indexOf('-P') + 1],
          `crash ${marker[0]}.${audio ? 'mp3' : 'mp4'}`
        )
        const progress = (id, size, total, status = 'downloading') =>
          running.stdout.write(
            '[download] 10% APPLAN2_FORMAT:' +
              JSON.stringify(id) +
              ' APPLAN2_PROGRESS:' +
              JSON.stringify({
                status,
                filename: file + '.' + id,
                downloaded_bytes: size,
                total_bytes: total
              }) +
              '\n'
          )
        if (env.runtime.abruptAfterWrite) {
          const tempArg = args.find((a) => a.startsWith('temp:'))
          const tempDir = tempArg ? tempArg.slice(5) : args[args.indexOf('-P') + 1]
          const partPath = join(
            tempDir,
            `abrupt ${marker[0]}.${audio ? 'm4a' : combined ? 'mp4' : 'fv.mp4'}.part`
          )
          await writeFile(partPath, Buffer.alloc(4000), { flag: 'wx' })
          env.runtime.abruptAfterWrite.resolve(partPath)
          return
        }
        const firstTotal = audio ? 15000 : combined ? 45000 : 30000
        progress(audio ? 'a' : 'v', 5000, firstTotal)
        await delay(275)
        progress(audio ? 'a' : 'v', 6000, firstTotal)
        if (!audio) progress('v', firstTotal, firstTotal, 'finished')
        if (!combined) progress('a', 15000, 15000, 'finished')
        await copyFile(fixture, file, 1)
        running.stdout.write('APPLAN2_FINAL_FILE:' + file + '\n')
        running.emit('close', 0, null)
      } catch (err) {
        env.runtime.failure = err
        running.emit('error', err)
      }
    })
    return running
  }

  try {
    if (subcmd === 'crash-seed') {
      const jobs = []
      for (const [i, [platform, source_url]] of queuedUrls.entries()) {
        const media = await MediaItem.create({ platform, source_url, title: `Crash ${platform}` })
        const modeSpec =
          i % 3 === 0
            ? { outputFormat: 'mp4', quality: '360p', videoDownloadMode: 'editing' }
            : i % 3 === 1
              ? { outputFormat: 'mp4', quality: '360p', videoDownloadMode: 'original' }
              : { outputFormat: 'mp3', audioBitrateKbps: 192 }
        const job = await env.service.createDownloadJob({ mediaItemId: media.id, ...modeSpec })
        env.runtime.abruptAfterWrite = Promise.withResolvers()
        // Run executeDownloadJob up to writing partial bytes with NO progress event, then simulate abrupt process death
        const execPromise = env.service.executeDownloadJob(job.id).catch(() => {})
        await env.runtime.abruptAfterWrite.promise
        env.runtime.abruptAfterWrite = null
        // Verify pre-dispatch DB state still has 0 downloaded_bytes and 0 progress!
        const dbRow = await DownloadJob.findByPk(job.id)
        assert.equal(dbRow.status, 'downloading')
        assert.equal(dbRow.downloaded_bytes, 0)
        assert.equal(dbRow.progress, 0)
        assert.ok(readTransferCheckpoint(dbRow))
        assert.equal(readTransferCheckpoint(dbRow).bytes, 0)
        // Simulate abrupt kill by NOT calling shutdownActiveDownloads and closing sequelize right away after releasing active map
        const activeEntry = env.service.getActiveDownloadProcess(job.id)
        activeEntry?.childProcess?.removeAllListeners()
        env.service.setActiveDownloadProcessForTesting(job.id, null)
        void execPromise
        jobs.push(job.id)
      }
      // Also create 1 manually paused control job (4000 / 45000) and 3 terminal jobs (completed, failed, cancelled)
      const ctrlMedia = await MediaItem.create({
        platform: 'youtube',
        source_url: queuedUrls[0][1],
        title: 'Control rows'
      })
      const pausedJob = await env.service.createDownloadJob({
        mediaItemId: ctrlMedia.id,
        outputFormat: 'mp4',
        quality: '360p',
        videoDownloadMode: 'original'
      })
      const plan = await env.service.prepareDownloadJobExecution(pausedJob.id)
      const claimedPaused = await env.service.claimQueuedDownloadJob(pausedJob.id)
      const rawCp = captureTransferCheckpoint(claimedPaused, plan, { bytes: 4000, total: 45000 })
      const verifiedCp = reconcileTransferCheckpoint(
        { ...claimedPaused.toJSON(), transfer_checkpoint: rawCp },
        workspace,
        {
          isResumable: true,
          reconciledBytes: 4000,
          files: [
            { path: join(plan.tempPath, `paused [job-${pausedJob.id}].fv.mp4.part`), size: 4000 }
          ]
        }
      )
      await writeFile(
        join(plan.tempPath, `paused [job-${pausedJob.id}].fv.mp4.part`),
        Buffer.alloc(4000),
        {
          flag: 'wx'
        }
      )
      await DownloadJob.update(
        {
          status: 'paused',
          downloaded_bytes: 4000,
          total_bytes: 45000,
          transfer_checkpoint: verifiedCp
        },
        { where: { id: pausedJob.id } }
      )
      for (const termStatus of ['completed', 'failed', 'cancelled']) {
        await DownloadJob.create({
          media_id: ctrlMedia.id,
          output_format: 'mp4',
          quality: '360p',
          video_download_mode: 'original',
          status: termStatus
        })
      }
      console.log(
        JSON.stringify({ stage: 'crash-seed', crashedJobs: jobs, pausedJobId: pausedJob.id })
      )
    } else if (subcmd === 'crash-restore-online' || subcmd === 'crash-restore-offline') {
      const online = subcmd === 'crash-restore-online'
      env.runtime.isOnline = online
      const enqueued = []
      await env.recovery.recoverInterruptedDownloadJobs({
        isOnline: online,
        enqueue: (id) => enqueued.push(id)
      })
      assert.equal(calls.length, 0, 'Startup recovery must not call external media analyzer')
      const rows = await DownloadJob.findAll({ order: [['id', 'ASC']], include: 'media' })
      const crashedRows = rows.slice(0, 5)
      for (const row of crashedRows) {
        const pub = row.toJSON()
        assert.equal(Object.hasOwn(pub, 'transfer_checkpoint'), false)
        assert.equal(pub.downloaded_bytes, 4000)
        assert.equal(row.status, online ? 'queued' : 'interrupted')
        if (row.output_format === 'mp4') {
          const expectedConf = row.media.platform === 'facebook' ? 'estimated' : 'exact'
          assert.deepEqual(pub.retainedTransfer, {
            bytes: 4000,
            total: 45000,
            confidence: expectedConf
          })
        } else {
          assert.deepEqual(pub.retainedTransfer, {
            bytes: 4000,
            total: null,
            confidence: 'unknown'
          })
        }
      }
      const pausedRow = rows[5]
      assert.equal(pausedRow.status, 'paused')
      assert.deepEqual(pausedRow.toJSON().retainedTransfer, {
        bytes: 4000,
        total: 45000,
        confidence: 'exact'
      })
      for (const termRow of rows.slice(6)) {
        assert.ok(['completed', 'failed', 'cancelled'].includes(termRow.status))
        assert.equal(enqueued.includes(termRow.id), false)
      }
      if (!online) {
        assert.deepEqual(enqueued, [])
        env.runtime.isOnline = true
        const rec = await env.network.resumeInterruptedNetworkJobs({
          isOnline: true,
          enqueue: (id) => enqueued.push(id)
        })
        assert.deepEqual(
          rec.resumedJobIds,
          crashedRows.map((r) => r.id)
        )
      }
      assert.deepEqual(
        enqueued,
        crashedRows.map((r) => r.id)
      )
      // Execute queue to verified completion
      let completedCount = 0
      const allCompleted = Promise.withResolvers()
      env.queue.setExecutorForTesting(async (id, opts) => {
        const res = await env.service.executeDownloadJob(id, opts)
        assert.equal(res.job.status, 'completed')
        assert.equal(res.job.transfer_checkpoint, null)
        if (++completedCount === enqueued.length) allCompleted.resolve()
      })
      for (const id of enqueued) {
        env.queue.enqueueDownloadJob(id)
      }
      await allCompleted.promise
      for (const id of enqueued) {
        assert.equal((await DownloadJob.findByPk(id)).status, 'completed')
      }
      assert.equal((await DownloadJob.findByPk(pausedRow.id)).status, 'paused')
      console.log(
        JSON.stringify({ stage: subcmd, recovered: enqueued.length, pausedPreserved: pausedRow.id })
      )
    }
    void arg
  } finally {
    dns.promises.lookup = actualLookup
    await env.close()
  }
}

if (isMain && mode === '--ui') {
  await runUiAndAppearanceVerification()
  process.exit(0)
} else if (isMain && mode === '--child') {
  await runCrashChild(process.argv[3], process.argv[4], process.argv[5])
  process.exit(0)
} else if (isMain) {
  const { default: test } = await import('node:test')

  // --------------------------------------------------------------------------
  // 1. Retained Evidence Preservation (R4-C3.1-REVIEW-001, Group A)
  // --------------------------------------------------------------------------
  test('C3.2 keeps verified delegated evidence only while repeat attempt is inconclusive across all workflows', () => {
    for (const bitrate of [128, 192, 320]) {
      const job = {
        id: bitrate,
        media_id: 1,
        status: 'paused',
        output_format: 'mp3',
        audio_bitrate_kbps: bitrate,
        downloaded_bytes: 4000
      }
      const execution = { downloadPath: root, transfer: describeTransfer({ outputFormat: 'mp3' }) }
      const verify = {
        isResumable: true,
        reconciledBytes: 4000,
        files: [{ path: join(root, `owned [job-${job.id}].m4a.part`), size: 4000 }]
      }
      job.transfer_checkpoint = captureTransferCheckpoint(job, execution, {
        bytes: 4000,
        total: 15000,
        streams: [{ id: 'a', bytes: 15000, confidence: 'exact' }]
      })
      job.transfer_checkpoint = reconcileTransferCheckpoint(job, root, verify)
      for (let repeat = 0; repeat < 3; repeat++) {
        const live = createTransferProgress(4000)
        live.select(execution.transfer)
        const raw = captureTransferCheckpoint(job, execution, {
          ...live.checkpoint(),
          inconclusive: live.hasInconclusiveSize(),
          streams: live.streamSizes()
        })
        assert.equal(raw, job.transfer_checkpoint)
        assert.deepEqual(getRetainedTransfer(job), {
          bytes: 4000,
          total: 15000,
          confidence: 'exact'
        })
        assert.equal(live.snapshot().speed, null)
        assert.equal(live.snapshot().eta, null)
      }
      // Estimated native size also preserved across immediate pause
      const estJob = { ...job, id: bitrate + 1000 }
      const estVerify = {
        isResumable: true,
        reconciledBytes: 4000,
        files: [{ path: join(root, `owned [job-${estJob.id}].m4a.part`), size: 4000 }]
      }
      estJob.transfer_checkpoint = captureTransferCheckpoint(estJob, execution, {
        bytes: 4000,
        total: 15000,
        streams: [{ id: 'a', bytes: 15000, confidence: 'estimated' }]
      })
      estJob.transfer_checkpoint = reconcileTransferCheckpoint(estJob, root, estVerify)
      assert.deepEqual(getRetainedTransfer(estJob), {
        bytes: 4000,
        total: 15000,
        confidence: 'estimated'
      })
      // Contradictory new evidence replaces old total instead of forcing stale evidence
      const conflicted = captureTransferCheckpoint(job, execution, {
        bytes: 4000,
        total: null,
        inconclusive: false
      })
      assert.equal(getRetainedTransfer({ ...job, transfer_checkpoint: conflicted }), null)
      assert.equal(reconcileTransferCheckpoint(job, root, { ...verify, isResumable: false }), null)
    }

    // Group A06, A09, A10: Unknown totals stay unknown; valid legacy v1 accepted; malformed rejected
    const job = {
      id: 41,
      media_id: 2,
      status: 'paused',
      output_format: 'mp4',
      video_download_mode: 'editing',
      quality: '360p',
      downloaded_bytes: 4000
    }
    const split = describeTransfer({
      video: { formatId: 'v', protocol: 'https', fileSize: 30000 },
      audio: { formatId: 'a', protocol: 'https', fileSize: 15000 }
    })
    const validCp = captureTransferCheckpoint(
      job,
      { downloadPath: root, transfer: split },
      { bytes: 4000, total: 45000 }
    )
    assert.ok(Buffer.byteLength(validCp) <= MAX_TRANSFER_CHECKPOINT_BYTES)
    assert.ok(readTransferCheckpoint({ ...job, transfer_checkpoint: validCp }))
    for (const bad of [
      '{',
      'x'.repeat(MAX_TRANSFER_CHECKPOINT_BYTES + 1),
      validCp.replace('"v":1', '"v":2'),
      validCp.replace('"job":41', '"job":99')
    ]) {
      assert.equal(readTransferCheckpoint({ ...job, transfer_checkpoint: bad }), null)
    }
  })

  // --------------------------------------------------------------------------
  // 2. Separate Video/Audio Retained-Byte Accounting (R4-C3.1-REVIEW-002, Group B)
  // --------------------------------------------------------------------------
  test('C3.2 per-stream video/audio accounting reconciles without double counting or rate spikes', () => {
    const job = {
      id: 7,
      media_id: 1,
      status: 'paused',
      output_format: 'mp4',
      quality: '360p',
      video_download_mode: 'editing',
      downloaded_bytes: 5000
    }
    const transfer = describeTransfer({
      video: { formatId: 'v', protocol: 'https', fileSize: 5000 },
      audio: { formatId: 'a', protocol: 'https', fileSize: 5000 }
    })
    // B02, B03, B05: Video finished [job-7].fv.mp4 = 5000, audio pending
    job.transfer_checkpoint = captureTransferCheckpoint(
      job,
      { downloadPath: root, transfer },
      { bytes: 5000, total: 10000 }
    )
    const filesystem = {
      isResumable: true,
      reconciledBytes: 5000,
      files: [{ path: join(root, 'owned [job-7].fv.mp4'), size: 5000 }]
    }
    const saved = readTransferCheckpoint({
      ...job,
      transfer_checkpoint: reconcileTransferCheckpoint(job, root, filesystem)
    })
    assert.deepEqual(
      saved.streams.map((s) => s.retained),
      [5000, null]
    )
    let time = 0
    const live = createTransferProgress(5000, () => time)
    live.select(transfer, { matchingRetainedPlan: true, retainedStreams: saved.streams })
    live.consume({ status: 'downloading', downloaded_bytes: 1000 }, 'a')
    assert.equal(live.snapshot().bytes, 6000)
    assert.equal(live.snapshot().percent, 60)
    assert.equal(live.snapshot().speed, null)
    time = 1000
    live.consume({ status: 'downloading', downloaded_bytes: 2000 }, 'a')
    assert.equal(live.snapshot().bytes, 7000)
    assert.equal(live.snapshot().percent, 70)
    assert.equal(live.snapshot().speed, 1000)
    assert.equal(live.snapshot().eta, 3)
    // Completed video re-reporting 5000 cannot double-count!
    live.consume({ status: 'finished', downloaded_bytes: 5000 }, 'v')
    assert.equal(live.snapshot().bytes, 7000)
    assert.equal(live.consume({ status: 'finished', downloaded_bytes: 5000 }, 'a'), true)

    // B04: Audio finished = 5000, video pending
    const fsAudio = {
      isResumable: true,
      reconciledBytes: 5000,
      files: [{ path: join(root, 'owned [job-7].fa.m4a'), size: 5000 }]
    }
    const savedAudio = readTransferCheckpoint({
      ...job,
      transfer_checkpoint: reconcileTransferCheckpoint(job, root, fsAudio)
    })
    assert.deepEqual(
      savedAudio.streams.map((s) => s.retained),
      [null, 5000]
    )
    let t2 = 0
    const live2 = createTransferProgress(5000, () => t2)
    live2.select(transfer, { matchingRetainedPlan: true, retainedStreams: savedAudio.streams })
    live2.consume({ status: 'downloading', downloaded_bytes: 1000 }, 'v')
    assert.equal(live2.snapshot().percent, 60)
    t2 = 1000
    live2.consume({ status: 'downloading', downloaded_bytes: 2000 }, 'v')
    assert.equal(live2.snapshot().percent, 70)
    assert.equal(live2.snapshot().speed, 1000)

    // B08: Contradictory counter regression triggers identityConflict
    t2 = 2000
    live2.consume({ status: 'downloading', downloaded_bytes: 1500 }, 'v')
    assert.equal(live2.snapshot().total, null)
    assert.equal(live2.snapshot().speed, null)

    // B09, B10, B11: Ambiguous retained [null, null] AND legacy matchingRetainedPlan:false with sum < offset stay conservative without spike
    for (const opts of [
      {
        matchingRetainedPlan: true,
        retainedStreams: saved.streams.map((s) => ({ ...s, retained: null }))
      },
      { matchingRetainedPlan: false, retainedStreams: [] }
    ]) {
      let t3 = 0
      const unresolved = createTransferProgress(5000, () => t3)
      unresolved.select(transfer, opts)
      unresolved.consume({ status: 'downloading', downloaded_bytes: 2000 }, 'a')
      assert.equal(unresolved.snapshot().bytes, 5000)
      assert.equal(unresolved.snapshot().total, null)
      assert.equal(unresolved.snapshot().speed, null)
      t3 = 500
      unresolved.consume({ status: 'downloading', downloaded_bytes: 1000 }, 'v')
      assert.equal(unresolved.snapshot().bytes, 5000)
      assert.equal(unresolved.snapshot().total, null)
      assert.equal(unresolved.snapshot().speed, null)
      t3 = 1000
      unresolved.consume({ status: 'downloading', downloaded_bytes: 5000 }, 'v')
      assert.equal(unresolved.snapshot().bytes, 7000)
      assert.equal(unresolved.snapshot().total, 10000)
      assert.equal(unresolved.snapshot().percent, 70)
      assert.equal(unresolved.snapshot().speed, null, 'B11: No artificial spike upon association')
      t3 = 2000
      unresolved.consume({ status: 'downloading', downloaded_bytes: 3000 }, 'a')
      assert.equal(unresolved.snapshot().bytes, 8000)
      assert.equal(unresolved.snapshot().speed, 1000)
    }
  })

  // --------------------------------------------------------------------------
  // 3. Early Interruption & Partial Reconciliation Safety (R4-C3.1-REVIEW-003, Group C)
  // --------------------------------------------------------------------------
  test('C3.2 zero-counter early recovery enforces canonical ownership, non-media/symlink rejection and exceeds/missing bounds', async () => {
    const folder = await mkdtemp(join(root, 'early-safety-'))
    const job = {
      id: 51,
      media_id: 1,
      status: 'interrupted',
      output_format: 'mp4',
      quality: '360p',
      video_download_mode: 'original',
      downloaded_bytes: 0
    }
    const transfer = describeTransfer({
      video: { formatId: 'v', protocol: 'http_dash_segments', fileSize: 5000 },
      audio: { formatId: 'a', protocol: 'https', fileSize: 5000 }
    })
    job.transfer_checkpoint = captureTransferCheckpoint(
      job,
      { downloadPath: folder, transfer },
      { bytes: 0, total: null }
    )
    const work = await prepareJobTemporaryWorkspace(job.id, folder)
    const validPart = join(work, 'owned [job-51].fv.mp4.part')
    await writeFile(validPart, Buffer.alloc(4000), { flag: 'wx' })

    const opts = { savedDownloadedBytes: 0, savedProgress: 0 }
    const verified = await verifyJobPartialDownload(job.id, folder, { ...opts, transferJob: job })
    assert.equal(verified.reconciledBytes, 4000)
    assert.equal(verified.isResumable, true)

    // C08: Reject missing/wrong media_id/corrupt checkpoint
    for (const transferJob of [
      null,
      { ...job, media_id: 2 },
      { ...job, transfer_checkpoint: '{' }
    ]) {
      const rejected = await verifyJobPartialDownload(job.id, folder, { ...opts, transferJob })
      assert.equal(rejected.isResumable, false)
      assert.equal(rejected.partialBytes, 4000)
    }

    // C04: Disk > persisted bytes within exact bound vs exceeding exact bound
    const positiveCp = reconcileTransferCheckpoint(job, folder, verified)
    await writeFile(validPart, Buffer.alloc(4500))
    const grownWithin = await verifyJobPartialDownload(job.id, folder, {
      savedDownloadedBytes: 4000,
      savedProgress: 0,
      transferJob: { ...job, downloaded_bytes: 4000, transfer_checkpoint: positiveCp }
    })
    assert.equal(grownWithin.reconciledBytes, 4500)
    assert.equal(grownWithin.isResumable, true)

    // C04/A07: Disk exceeds exact stream size (6000 > 5000 on video, or 12000 > 10000 overall) clears invalidated total cleanly while retaining verified bytes
    await writeFile(validPart, Buffer.alloc(6000))
    const overExact = reconcileTransferCheckpoint(
      { ...job, downloaded_bytes: 4000, transfer_checkpoint: positiveCp },
      folder,
      { isResumable: true, reconciledBytes: 6000, files: [{ path: validPart, size: 6000 }] }
    )
    assert.deepEqual(
      getRetainedTransfer({ ...job, downloaded_bytes: 6000, transfer_checkpoint: overExact }),
      {
        bytes: 6000,
        total: null,
        confidence: 'unknown'
      }
    )
    const overTotal = reconcileTransferCheckpoint(
      { ...job, downloaded_bytes: 4000, transfer_checkpoint: positiveCp },
      folder,
      { isResumable: true, reconciledBytes: 12000, files: [{ path: validPart, size: 12000 }] }
    )
    assert.deepEqual(
      getRetainedTransfer({ ...job, downloaded_bytes: 12000, transfer_checkpoint: overTotal }),
      {
        bytes: 12000,
        total: null,
        confidence: 'unknown'
      }
    )
    // Restore 4000 bytes
    await writeFile(validPart, Buffer.alloc(4000))

    // C05: Disk < persisted (within tolerance vs truncated >5MB)
    const shrankWithin = await verifyJobPartialDownload(job.id, folder, {
      savedDownloadedBytes: 4500,
      savedProgress: 0
    })
    assert.equal(shrankWithin.reconciledBytes, 4000)
    assert.equal(shrankWithin.isResumable, true)
    const truncated = await verifyJobPartialDownload(job.id, folder, {
      savedDownloadedBytes: 20 * 1024 * 1024,
      savedProgress: 40
    })
    assert.equal(truncated.isResumable, false)
    assert.equal(isPartialDownloadResumable(truncated), false)

    // C07: Wrong extension or format inside owned workspace rejected by matchesEarlyTransferFiles
    const wrongExt = join(work, 'arbitrary [job-51].txt.part')
    await writeFile(wrongExt, Buffer.alloc(100), { flag: 'wx' })
    assert.equal(
      (await verifyJobPartialDownload(job.id, folder, { ...opts, transferJob: job })).isResumable,
      false
    )
    await unlink(wrongExt)

    // C08: Foreign job file inside workspace rejected
    const foreignPath = join(work, 'foreign [job-52].fa.m4a.part')
    await writeFile(foreignPath, Buffer.alloc(1000), { flag: 'wx' })
    assert.equal(
      (await verifyJobPartialDownload(job.id, folder, { ...opts, transferJob: job })).isResumable,
      false
    )
    await unlink(foreignPath)

    // C09: Unsafe Windows junction inside partial dir rejected with isUnsafe: true
    const juncFolder = await mkdtemp(join(root, 'unsafe-junction-'))
    const outsideTarget = join(root, 'media')
    const partialRoot = join(juncFolder, '.applan2-partial-downloads')
    await mkdir(partialRoot)
    await symlink(outsideTarget, join(partialRoot, 'job-77'), 'junction')
    const unsafeCheck = await verifyJobPartialDownload(77, juncFolder, {
      savedDownloadedBytes: 4000,
      savedProgress: 0
    })
    assert.equal(unsafeCheck.isUnsafe, true)
    assert.equal(unsafeCheck.isResumable, false)
    void matchesEarlyTransferFiles
  })

  // --------------------------------------------------------------------------
  // 4. Managed Production Lifecycle (Repeated Pause, Split Streams, Errors, Cancellation)
  // --------------------------------------------------------------------------
  test('C3.2 managed production service handles repeated pause, split video+audio, 416, cancellation and changed source', async () => {
    const workspace = await mkdtemp(join(root, 'managed-lifecycle-'))
    const env = await createManagedEnv(workspace)
    const { DownloadJob, MediaItem } = env.models
    const { default: dns } = await import('node:dns')
    const actualLookup = dns.promises.lookup
    dns.promises.lookup = async () => [{ address: '93.184.216.34', family: 4 }]

    let modeBehavior = 'pause4k'
    let analyzerExactSize = 30000
    env.analyzer.setAnalyzerForTesting(async (input) => {
      env.runtime.analyzerCalls++
      const formats = [
        {
          format_id: 'v',
          ext: 'mp4',
          width: 640,
          height: 360,
          protocol: 'https',
          dynamic_range: 'SDR',
          vcodec: 'avc1.640028',
          acodec: 'none',
          filesize: analyzerExactSize
        },
        {
          format_id: 'a',
          ext: 'm4a',
          protocol: 'https',
          vcodec: 'none',
          acodec: 'mp4a.40.2',
          filesize: 15000
        }
      ]
      return env.analyzer.parseMediaMetadata(
        { id: 'mg1', title: 'Managed Fixture', duration: 1, formats },
        'youtube',
        input
      )
    })
    env.cleanup.setCleanupHandlerForTesting((jobId, downloadPath) => {
      env.runtime.cleanupCalls++
      if (modeBehavior === 'realCleanup') {
        env.cleanup.resetCleanupHandlerForTesting()
        return env.cleanup.cleanupJobTemporaryFiles(jobId, downloadPath)
      }
      return { success: true }
    })
    env.runtime.probe = async () => ({
      stdout: JSON.stringify({
        format: { format_name: 'mp3', duration: '1.0' },
        streams: [{ index: 0, codec_type: 'audio', codec_name: 'mp3', profile: 'LC' }]
      })
    })
    let probeMp4 = false
    env.runtime.probe = async (_exe, args) => {
      const isMp3 = args.at(-1).endsWith('.mp3') && !probeMp4
      return {
        stdout: JSON.stringify({
          format: { format_name: isMp3 ? 'mp3' : 'mov,mp4', duration: '1.0' },
          streams: [
            { index: 0, codec_type: 'audio', codec_name: isMp3 ? 'mp3' : 'aac', profile: 'LC' },
            ...(isMp3
              ? []
              : [
                  {
                    index: 1,
                    codec_type: 'video',
                    codec_name: 'h264',
                    profile: 'High',
                    width: 640,
                    height: 360,
                    pix_fmt: 'yuv420p'
                  }
                ])
          ]
        })
      }
    }

    let capturedFirstChild = null
    env.runtime.spawn = (_helper, args) => {
      const running = new EventEmitter()
      running.stdout = new PassThrough()
      running.stderr = new PassThrough()
      setImmediate(async () => {
        try {
          running.stdout.write('APPLAN2_PID:22\nAPPLAN2_PGID:22\n')
          if (args[1] === tools.ffmpeg) {
            await copyFile(fixture, args.at(-1), 1)
            running.emit('close', 0, null)
            return
          }
          const marker = args[args.indexOf('-o') + 1].match(/\[job-(\d+)\]/)
          const jobId = Number(marker[1])
          const tempArg = args.find((a) => a.startsWith('temp:'))
          const tempDir = tempArg ? tempArg.slice(5) : args[args.indexOf('-P') + 1]
          const file = join(args[args.indexOf('-P') + 1], `mg ${marker[0]}.mp3`)
          const emitProg = (id, bytes, total, status = 'downloading') =>
            running.stdout.write(
              '[download] 10% APPLAN2_FORMAT:' +
                JSON.stringify(id) +
                ' APPLAN2_PROGRESS:' +
                JSON.stringify({
                  status,
                  filename: file + '.' + id,
                  downloaded_bytes: bytes,
                  total_bytes: total
                }) +
                '\n'
            )

          if (modeBehavior === 'pause4k' || modeBehavior === 'editingPause4k') {
            const editing = modeBehavior === 'editingPause4k'
            await writeFile(join(tempDir, `mg ${marker[0]}.${editing ? 'fv.mp4' : 'm4a'}.part`), Buffer.alloc(4000), {
              flag: 'wx'
            })
            emitProg(editing ? 'v' : '251', 4000, editing ? 30000 : 15000)
            env.runtime.ready.resolve()
            return
          }
          if (modeBehavior === 'quietImmediatePause') {
            env.runtime.ready.resolve()
            return
          }
          if (modeBehavior === 'splitPauseVideo5k') {
            await writeFile(join(tempDir, `mg ${marker[0]}.fv.mp4`), Buffer.alloc(5000), {
              flag: 'wx'
            })
            emitProg('v', 5000, 30000, 'finished')
            env.runtime.ready.resolve()
            return
          }
          if (modeBehavior === 'splitResumeAudio') {
            const before = env.service.listActiveDownloadProgress().find((x) => x.id === jobId)
            assert.equal(before.bytes, 5000)
            assert.equal(before.total, 45000)
            emitProg('a', 1000, 15000)
            const snap1 = env.service.listActiveDownloadProgress().find((x) => x.id === jobId)
            assert.equal(snap1.bytes, 6000)
            assert.equal(snap1.speed, null)
            await delay(280)
            emitProg('a', 2000, 15000)
            const snap2 = env.service.listActiveDownloadProgress().find((x) => x.id === jobId)
            assert.equal(snap2.bytes, 7000)
            assert.ok(snap2.speed > 0 && snap2.eta > 0)
            emitProg('a', 15000, 15000, 'finished')
            emitProg('v', 30000, 30000, 'finished')
            await copyFile(fixture, join(args[args.indexOf('-P') + 1], `mg ${marker[0]}.mp4`), 1)
            running.stdout.write(
              'APPLAN2_FINAL_FILE:' +
                join(args[args.indexOf('-P') + 1], `mg ${marker[0]}.mp4`) +
                '\n'
            )
            running.emit('close', 0, null)
            return
          }
          if (modeBehavior === 'http416Once') {
            if (!capturedFirstChild) {
              capturedFirstChild = running
              running.stderr.write('ERROR: HTTP Error 416: Requested Range Not Satisfiable\n')
              running.emit('close', 1, null)
              return
            }
            // Also verify stale event from old child cannot mutate DB!
            capturedFirstChild.stdout.write(
              '[download] 10% APPLAN2_FORMAT:"251" APPLAN2_PROGRESS:' +
                JSON.stringify({
                  status: 'downloading',
                  filename: file,
                  downloaded_bytes: 999999,
                  total_bytes: 999999
                }) +
                '\n'
            )
            emitProg('251', 15000, 15000, 'finished')
            await copyFile(fixture, file, 1)
            running.stdout.write('APPLAN2_FINAL_FILE:' + file + '\n')
            running.emit('close', 0, null)
            return
          }
          if (modeBehavior === 'rateLimit429' || modeBehavior === 'forbidden403') {
            running.stderr.write(
              modeBehavior === 'rateLimit429'
                ? 'ERROR: HTTP Error 429: Too Many Requests\n'
                : 'ERROR: HTTP Error 403: Forbidden\n'
            )
            running.emit('close', 1, null)
            return
          }
          if (modeBehavior === 'editPausedComplete') {
            emitProg('v', 5000, 30000)
            await delay(275)
            emitProg('v', 6000, 30000)
            emitProg('v', 30000, 30000, 'finished')
            emitProg('a', 15000, 15000, 'finished')
            const srcOut = join(tempDir, `mg ${marker[0]}.mp4`)
            await copyFile(fixture, srcOut, 1)
            running.stdout.write('APPLAN2_FINAL_FILE:' + srcOut + '\n')
            running.emit('close', 0, null)
            return
          }
          if (modeBehavior === 'mp3Complete') {
            emitProg('251', 5000, 15000)
            await delay(275)
            emitProg('251', 6000, 15000)
            emitProg('251', 15000, 15000, 'finished')
            await copyFile(fixture, file, 1)
            running.stdout.write('APPLAN2_FINAL_FILE:' + file + '\n')
            running.emit('close', 0, null)
            return
          }
        } catch (err) {
          env.runtime.failure = err
          running.emit('error', err)
        }
      })
      return running
    }

    try {
      const media = await MediaItem.create({
        platform: 'youtube',
        source_url: 'https://www.youtube.com/watch?v=c32managed01',
        title: 'Managed Media'
      })
      // A02, A03: Managed MP3 pause -> 3x resume & immediate pause -> completion
      const mp3Job = await env.service.createDownloadJob({
        mediaItemId: media.id,
        outputFormat: 'mp3',
        audioBitrateKbps: 192
      })
      env.runtime.ready = Promise.withResolvers()
      modeBehavior = 'pause4k'
      const run1 = env.service.executeDownloadJob(mp3Job.id).catch((e) => e)
      await env.runtime.ready.promise
      assert.equal((await env.queue.pauseDownloadJob(mp3Job.id)).outcome, 'paused')
      await run1
      const initialRetained = (await DownloadJob.findByPk(mp3Job.id)).toJSON().retainedTransfer
      assert.deepEqual(initialRetained, { bytes: 4000, total: 15000, confidence: 'exact' })

      modeBehavior = 'quietImmediatePause'
      for (let i = 0; i < 3; i++) {
        assert.equal(
          (await env.queue.resumeDownloadJob(mp3Job.id, { isOnline: true, enqueue: () => {} }))
            .outcome,
          'resumed'
        )
        env.runtime.ready = Promise.withResolvers()
        const runRepeat = env.service.executeDownloadJob(mp3Job.id).catch((e) => e)
        await env.runtime.ready.promise
        assert.equal((await env.queue.pauseDownloadJob(mp3Job.id)).outcome, 'paused')
        await runRepeat
        const after = (await DownloadJob.findByPk(mp3Job.id)).toJSON().retainedTransfer
        assert.deepEqual(after, initialRetained, `Repeat #${i + 1} must keep 4000/15000`)
        assert.deepEqual(env.service.listActiveDownloadProgress(), [])
      }
      // Resume MP3 to completion
      assert.equal(
        (await env.queue.resumeDownloadJob(mp3Job.id, { isOnline: true, enqueue: () => {} }))
          .outcome,
        'resumed'
      )
      modeBehavior = 'mp3Complete'
      const mp3Done = await env.service.executeDownloadJob(mp3Job.id)
      assert.equal(mp3Done.job.status, 'completed')
      assert.equal(mp3Done.job.transfer_checkpoint, null)

      // B02, B03, D12, D13: Managed Split MP4 video=5000 finished + audio=1000..2000 -> completion, plus HTTP 416 retry
      probeMp4 = true
      const mp4Job = await env.service.createDownloadJob({
        mediaItemId: media.id,
        outputFormat: 'mp4',
        quality: '360p',
        videoDownloadMode: 'original'
      })
      modeBehavior = 'splitPauseVideo5k'
      env.runtime.ready = Promise.withResolvers()
      const splitP1 = env.service.executeDownloadJob(mp4Job.id).catch((e) => e)
      await env.runtime.ready.promise
      assert.equal((await env.queue.pauseDownloadJob(mp4Job.id)).outcome, 'paused')
      await splitP1
      assert.deepEqual((await DownloadJob.findByPk(mp4Job.id)).toJSON().retainedTransfer, {
        bytes: 5000,
        total: 45000,
        confidence: 'exact'
      })
      // D08: Changed exact stream size blocks before launch and preserves partial
      analyzerExactSize = 31000
      assert.equal(
        (await env.queue.resumeDownloadJob(mp4Job.id, { isOnline: true, enqueue: () => {} }))
          .outcome,
        'resumed'
      )
      await assert.rejects(() => env.service.executeDownloadJob(mp4Job.id), /changed|preserved/i)
      const tempDir = join(workspace, '.applan2-partial-downloads', `job-${mp4Job.id}`)
      assert.equal((await stat(join(tempDir, `mg [job-${mp4Job.id}].fv.mp4`))).size, 5000)

      // Restore analyzer size, fix status to paused, resume with splitResumeAudio
      analyzerExactSize = 30000
      await DownloadJob.update(
        { status: 'paused', error_message: null },
        { where: { id: mp4Job.id } }
      )
      assert.equal(
        (await env.queue.resumeDownloadJob(mp4Job.id, { isOnline: true, enqueue: () => {} }))
          .outcome,
        'resumed'
      )
      modeBehavior = 'splitResumeAudio'
      const splitDone = await env.service.executeDownloadJob(mp4Job.id)
      assert.equal(splitDone.job.status, 'completed')

      // D11, D12, D13: HTTP 416 bounded retry clears checkpoint, rejects stale child event, completes
      probeMp4 = false
      const rangeJob = await env.service.createDownloadJob({
        mediaItemId: media.id,
        outputFormat: 'mp3',
        audioBitrateKbps: 128
      })
      modeBehavior = 'pause4k'
      env.runtime.ready = Promise.withResolvers()
      const rangeP1 = env.service.executeDownloadJob(rangeJob.id).catch((e) => e)
      await env.runtime.ready.promise
      assert.equal((await env.queue.pauseDownloadJob(rangeJob.id)).outcome, 'paused')
      await rangeP1
      assert.equal(
        (await env.queue.resumeDownloadJob(rangeJob.id, { isOnline: true, enqueue: () => {} }))
          .outcome,
        'resumed'
      )
      modeBehavior = 'http416Once'
      const rangeDone = await env.service.executeDownloadJob(rangeJob.id)
      assert.equal(rangeDone.job.status, 'completed')

      // D03: Cancellation during recovery clears partial & never restarts
      modeBehavior = 'realCleanup'
      const cancelJob = await env.service.createDownloadJob({
        mediaItemId: media.id,
        outputFormat: 'mp4',
        quality: '360p',
        videoDownloadMode: 'original'
      })
      const cPlan = await env.service.prepareDownloadJobExecution(cancelJob.id)
      await writeFile(
        join(cPlan.tempPath, `cancel [job-${cancelJob.id}].fv.mp4.part`),
        Buffer.alloc(2000),
        {
          flag: 'wx'
        }
      )
      await DownloadJob.update(
        { status: 'interrupted', downloaded_bytes: 2000 },
        { where: { id: cancelJob.id } }
      )
      assert.equal((await env.queue.cancelDownloadJob(cancelJob.id)).outcome, 'cancelled')
      const cancelledRow = await DownloadJob.findByPk(cancelJob.id)
      assert.equal(cancelledRow.status, 'cancelled')
      assert.equal(cancelledRow.toJSON().retainedTransfer, undefined)
      await assert.rejects(() => stat(cPlan.tempPath), { code: 'ENOENT' })
      env.recovery.resetRecoveryTrackingForTesting()
      const recAfterCancel = await env.recovery.recoverInterruptedDownloadJobs({
        isOnline: true,
        enqueue: () => {
          throw Error('Cancelled job must not be enqueued')
        }
      })
      assert.equal(recAfterCancel.recoveredJobIds.includes(cancelJob.id), false)

      // A11: Editing MP4 repeated pause -> resume with live progress -> completion
      probeMp4 = true
      const editJob = await env.service.createDownloadJob({
        mediaItemId: media.id,
        outputFormat: 'mp4',
        quality: '360p',
        videoDownloadMode: 'editing'
      })
      modeBehavior = 'editingPause4k'
      env.runtime.ready = Promise.withResolvers()
      const editP1 = env.service.executeDownloadJob(editJob.id).catch((e) => e)
      await env.runtime.ready.promise
      assert.equal((await env.queue.pauseDownloadJob(editJob.id)).outcome, 'paused')
      await editP1
      assert.equal(
        (await env.queue.resumeDownloadJob(editJob.id, { isOnline: true, enqueue: () => {} }))
          .outcome,
        'resumed'
      )
      modeBehavior = 'editPausedComplete'
      const editDone = await env.service.executeDownloadJob(editJob.id)
      assert.equal(editDone.job.status, 'completed')
      assert.equal(editDone.job.transfer_checkpoint, null)

      // D15: Editing 99% local-source finalization restart offline completes via local ffmpeg without analyzer/yt-dlp
      const localEditJob = await env.service.createDownloadJob({
        mediaItemId: media.id,
        outputFormat: 'mp4',
        quality: '360p',
        videoDownloadMode: 'editing'
      })
      const lePlan = await env.service.prepareDownloadJobExecution(localEditJob.id)
      await copyFile(fixture, join(lePlan.tempPath, `localedit [job-${localEditJob.id}].mp4`), 1)
      await DownloadJob.update(
        { status: 'interrupted', progress: 99, downloaded_bytes: 45000 },
        { where: { id: localEditJob.id } }
      )
      env.runtime.isOnline = false
      const analyzerBeforeLocal = env.runtime.analyzerCalls
      const recLocalEdit = await env.recovery.recoverInterruptedDownloadJobs({
        isOnline: false,
        enqueue: () => {}
      })
      assert.equal(recLocalEdit.recoveredJobIds.includes(localEditJob.id), true)
      const localEditDone = await env.service.executeDownloadJob(localEditJob.id)
      assert.equal(localEditDone.job.status, 'completed')
      assert.equal(localEditDone.job.transfer_checkpoint, null)
      assert.equal(env.runtime.analyzerCalls, analyzerBeforeLocal)
      env.runtime.isOnline = true

      // D10, D14: HTTP 429 rate-limit and 403 Forbidden never classify as network failures and stay failed
      for (const [tag, expectedCode] of [
        ['rateLimit429', DOWNLOAD_ERROR_CODES.RATE_LIMITED],
        ['forbidden403', DOWNLOAD_ERROR_CODES.SOURCE_ACCESS_DENIED]
      ]) {
        const errJob = await env.service.createDownloadJob({
          mediaItemId: media.id,
          outputFormat: 'mp4',
          quality: '360p',
          videoDownloadMode: 'original'
        })
        modeBehavior = tag
        const failure = await env.service.executeDownloadJob(errJob.id).catch((e) => e)
        assert.equal(failure.code, expectedCode)
        assert.equal(isTransientNetworkError(failure), false)
        assert.equal((await DownloadJob.findByPk(errJob.id)).status, 'failed')
      }
      const postErrRec = await env.network.resumeInterruptedNetworkJobs({
        isOnline: true,
        enqueue: () => {
          throw Error('Failed 429/403 jobs must never auto-retry on network reconnect')
        }
      })
      assert.deepEqual(postErrRec.resumedJobIds, [])
    } finally {
      dns.promises.lookup = actualLookup
      await env.close()
    }
    void cleanupJobTemporaryFiles
    void hasChangedTransferDestination
    void withholdTransferCheckpoint
  })

  // --------------------------------------------------------------------------
  // 5. Genuine Separate-Process Abrupt Crash Reproduction & Online/Offline Recovery
  // --------------------------------------------------------------------------
  test('C3.2 separate-process abrupt interruption before first byte checkpoint recovers safely in online and offline restarts', async () => {
    for (const modeDir of ['crash-online', 'crash-offline']) {
      const target = join(root, modeDir)
      const uniqueDir = `${modeDir}-${Date.now()}`
      void target
      const seedRes = await execFileAsync(
        process.execPath,
        ['tests/step0520_1_r4_phase_c3_2_tests.mjs', '--child', 'crash-seed', uniqueDir],
        { cwd: process.cwd(), encoding: 'utf8', timeout: 30000 }
      )
      assert.match(seedRes.stdout, /"stage":"crash-seed"/)
      const restoreMode =
        modeDir === 'crash-online' ? 'crash-restore-online' : 'crash-restore-offline'
      const restoreRes = await execFileAsync(
        process.execPath,
        ['tests/step0520_1_r4_phase_c3_2_tests.mjs', '--child', restoreMode, uniqueDir],
        { cwd: process.cwd(), encoding: 'utf8', timeout: 30000 }
      )
      assert.match(restoreRes.stdout, new RegExp(`"stage":"${restoreMode}","recovered":5`))
    }
  })

  // --------------------------------------------------------------------------
  // 6. Future Synthetic Providers & Registry Protection (Section 18)
  // --------------------------------------------------------------------------
  test('C3.2 shared capability recovery works for future synthetic providers without enabling disabled candidates', async () => {
    const enabledIds = platformRegistry.listEnabledPlatforms().map((p) => p.id)
    assert.deepEqual(enabledIds, ['youtube', 'facebook', 'instagram', 'tiktok', 'twitter'])
    for (const disabled of ['internetarchive', 'jamendo']) {
      const entry = platformRegistry.getPlatform(disabled)
      assert.equal(entry?.enabled, false)
    }

    const futureFolder = await mkdtemp(join(root, 'future-provider-'))
    const fixtures = [
      ['future_direct', 'https'],
      ['future_hls', 'm3u8_native'],
      ['future_dash', 'http_dash_segments'],
      ['future_delegated', 'm3u8']
    ]
    for (const [id, protocol] of fixtures) {
      const job = {
        id: id.length * 10,
        media_id: 77,
        status: 'paused',
        output_format: id === 'future_delegated' ? 'mp3' : 'mp4',
        quality: id === 'future_delegated' ? null : '720p',
        video_download_mode: id === 'future_delegated' ? null : 'original',
        audio_bitrate_kbps: id === 'future_delegated' ? 192 : null,
        downloaded_bytes: 0
      }
      const transfer = describeTransfer({
        outputFormat: job.output_format,
        ...(job.output_format === 'mp4'
          ? { video: { formatId: 'fv1', protocol, fileSize: 12000 } }
          : { audio: { formatId: null, protocol, fileSize: null } })
      })
      job.transfer_checkpoint = captureTransferCheckpoint(
        job,
        { downloadPath: futureFolder, transfer },
        { bytes: 0, total: null }
      )
      const work = await prepareJobTemporaryWorkspace(job.id, futureFolder)
      const partName =
        job.output_format === 'mp3'
          ? `fut [job-${job.id}].m4a.part`
          : `fut [job-${job.id}].mp4.part`
      await writeFile(join(work, partName), Buffer.alloc(4000), { flag: 'wx' })
      const partial = await verifyJobPartialDownload(job.id, futureFolder, {
        savedDownloadedBytes: 0,
        savedProgress: 0,
        transferJob: job
      })
      assert.equal(
        partial.isResumable,
        true,
        `Future capability ${id} early partial must recover cleanly`
      )
      assert.equal(partial.reconciledBytes, 4000)
    }
  })

  // --------------------------------------------------------------------------
  // 7. Mounted Two-View UI & Full Appearance Matrix (Subprocess with electron_loader)
  // --------------------------------------------------------------------------
  test('C3.2 mounted Recent Downloads and Downloads Manager render matching recovery metrics across all themes', async () => {
    const res = await execFileAsync(
      process.execPath,
      [
        '--loader',
        './tests/loaders/electron_loader.mjs',
        'tests/step0520_1_r4_phase_c3_2_tests.mjs',
        '--ui'
      ],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 60000 }
    )
    assert.match(res.stdout, /"stage":"c32_ui_appearance"/)
  })

  // --------------------------------------------------------------------------
  // 8. Controlled Performance & Resource Distribution Measurements (C3.2.09)
  // --------------------------------------------------------------------------
  test('C3.2 measures bounded checkpoint writes and repeated preparation/recovery distributions', async () => {
    const workspace = await mkdtemp(join(root, 'perf-bench-'))
    const env = await createManagedEnv(workspace)
    const { MediaItem, DownloadJob } = env.models
    const { default: dns } = await import('node:dns')
    const actualLookup = dns.promises.lookup
    dns.promises.lookup = async () => [{ address: '93.184.216.34', family: 4 }]
    env.analyzer.setAnalyzerForTesting(async (input) =>
      env.analyzer.parseMediaMetadata(
        {
          id: 'perf1',
          title: 'Perf fixture',
          duration: 1,
          formats: [
            {
              format_id: 'v',
              ext: 'mp4',
              width: 640,
              height: 360,
              protocol: 'https',
              dynamic_range: 'SDR',
              vcodec: 'avc1.640028',
              acodec: 'none',
              filesize: 30000
            },
            {
              format_id: 'a',
              ext: 'm4a',
              protocol: 'https',
              vcodec: 'none',
              acodec: 'mp4a.40.2',
              filesize: 15000
            }
          ]
        },
        'youtube',
        input
      )
    )

    const summarize = (samples) => {
      const sorted = [...samples].sort((a, b) => a - b)
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
      const median = sorted[Math.floor(sorted.length / 2)]
      return {
        n: sorted.length,
        minMs: Number(sorted[0].toFixed(3)),
        medianMs: Number(median.toFixed(3)),
        p95Ms: Number(p95.toFixed(3)),
        maxMs: Number(sorted.at(-1).toFixed(3))
      }
    }

    try {
      const media = await MediaItem.create({
        platform: 'youtube',
        source_url: 'https://www.youtube.com/watch?v=c32perf001',
        title: 'Perf'
      })
      const freshPrep = []
      const verifyLatencies = []
      const reconcileLatencies = []
      let maxCheckpointBytes = 0
      const jobs = []
      for (let i = 0; i < 10; i++) {
        const job = await env.service.createDownloadJob({
          mediaItemId: media.id,
          outputFormat: 'mp4',
          quality: '360p',
          videoDownloadMode: 'original'
        })
        const t0 = performance.now()
        const plan = await env.service.prepareDownloadJobExecution(job.id)
        freshPrep.push(performance.now() - t0)
        const claimed = await env.service.claimQueuedDownloadJob(job.id)
        const cp0 = captureTransferCheckpoint(claimed, plan, { bytes: 0, total: null })
        maxCheckpointBytes = Math.max(maxCheckpointBytes, Buffer.byteLength(cp0))
        await writeFile(
          join(plan.tempPath, `perf [job-${job.id}].fv.mp4.part`),
          Buffer.alloc(4000),
          { flag: 'wx' }
        )
        const earlyRow = {
          ...claimed.toJSON(),
          downloaded_bytes: 0,
          progress: 0,
          transfer_checkpoint: cp0
        }
        const tv0 = performance.now()
        const verified = await verifyJobPartialDownload(job.id, workspace, {
          savedDownloadedBytes: 0,
          savedProgress: 0,
          transferJob: earlyRow
        })
        verifyLatencies.push(performance.now() - tv0)
        const tr0 = performance.now()
        const reconciled = reconcileTransferCheckpoint(earlyRow, workspace, verified)
        reconcileLatencies.push(performance.now() - tr0)
        maxCheckpointBytes = Math.max(maxCheckpointBytes, Buffer.byteLength(reconciled))
        await DownloadJob.update(
          { status: 'interrupted', downloaded_bytes: 0, progress: 0, transfer_checkpoint: cp0 },
          { where: { id: job.id } }
        )
        jobs.push(job.id)
      }

      // Measure startup offline + reconnect across those 10 jobs
      env.recovery.resetRecoveryTrackingForTesting()
      const off0 = performance.now()
      await env.recovery.recoverInterruptedDownloadJobs({ isOnline: false, enqueue: () => {} })
      const offlineRecoveryMs = Number((performance.now() - off0).toFixed(3))

      const recEnq = []
      const r0 = performance.now()
      await env.network.resumeInterruptedNetworkJobs({
        isOnline: true,
        enqueue: (id) => recEnq.push(id)
      })
      const reconnectMs = Number((performance.now() - r0).toFixed(3))
      assert.equal(recEnq.length, 10)

      // Measure coalescing coordinator depth & writes across 200 inputs
      // 1) Synchronous same-turn submissions coalesce into 1 write
      let sameTurnWrites = 0
      const sameTurnCoalescer = createProgressCheckpoint(async (payload) => {
        sameTurnWrites++
        assert.deepEqual(payload, { bytes: [200, 200] })
      })
      for (let i = 1; i <= 200; i++) sameTurnCoalescer.schedule({ bytes: [i, 200] })
      assert.equal(await sameTurnCoalescer.flush(), null)
      assert.equal(sameTurnWrites, 1)

      // 2) Active in-flight write coalesces all 199 follow-up updates into 1 trailing write (total 2)
      let inFlight = 0
      let maxInFlight = 0
      let writes = 0
      const gate = Promise.withResolvers()
      const coalescer = createProgressCheckpoint(async (payload) => {
        writes++
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (writes === 1) await gate.promise
        else assert.deepEqual(payload, { bytes: [200, 200] })
        inFlight--
      })
      coalescer.schedule({ bytes: [1, 200] })
      await Promise.resolve()
      for (let i = 2; i <= 200; i++) coalescer.schedule({ bytes: [i, 200] })
      gate.resolve()
      assert.equal(await coalescer.flush(), null)
      assert.equal(maxInFlight, 1)
      assert.equal(writes, 2)

      // Verify zero readFile/copyFile calls on media inside downloadCleanupService.js & transferContinuity.js
      const cleanupSrc = await readFile(
        resolve('src/main/backend/services/downloadCleanupService.js'),
        'utf8'
      )
      const continuitySrc = await readFile(
        resolve('src/main/backend/coreModules/liveProgress/transferContinuity.js'),
        'utf8'
      )
      assert.equal(/\breadFile\b|\bcopyFile\b/.test(cleanupSrc), false)
      assert.equal(/\breadFile\b|\bcopyFile\b/.test(continuitySrc), false)

      const metrics = {
        stage: 'c32_perf_metrics',
        maxCheckpointBytes,
        maxCheckpointCap: MAX_TRANSFER_CHECKPOINT_BYTES,
        freshPrep: summarize(freshPrep),
        partialVerify4k: summarize(verifyLatencies),
        reconcileCheckpoint: summarize(reconcileLatencies),
        offlineRecovery10JobsMs: offlineRecoveryMs,
        reconnect10JobsMs: reconnectMs,
        coalescer200Inputs: { sameTurnWrites, writes, maxInFlight, pendingCap: 1 }
      }
      assert.ok(maxCheckpointBytes <= MAX_TRANSFER_CHECKPOINT_BYTES)
      console.log('C32_METRICS_JSON:' + JSON.stringify(metrics))
    } finally {
      dns.promises.lookup = actualLookup
      await env.close()
    }
  })
}
