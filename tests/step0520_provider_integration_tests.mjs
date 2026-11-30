import assert from 'node:assert/strict'
import dns from 'node:dns'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { PLATFORM_DOMAINS, detectPlatform } from '../src/main/backend/providers/providerManager.js'
import { PLATFORM_DEFINITIONS } from '../src/main/backend/providers/platformRegistry/platformDefinitions.js'
import {
  createPlatformRegistry,
  platformRegistry
} from '../src/main/backend/providers/platformRegistry/platformRegistry.js'
import { isStablePlatformId } from '../src/main/backend/providers/platformRegistry/registryValidation.js'
import { validateMediaUrlSyntax } from '../src/main/backend/services/mediaUrlSecurityService.js'
import { validateMediaUrlInput } from '../src/renderer/src/utils/mediaUrlInput.js'
import { assertMediaAnalyzeResponse } from './helpers/apiResponseContracts.js'

const legacyDomains = {
  youtube: ['youtube.com', 'youtu.be'],
  facebook: ['facebook.com', 'fb.watch'],
  instagram: ['instagram.com'],
  tiktok: ['tiktok.com'],
  twitter: ['twitter.com', 'x.com']
}
const legacyIds = Object.keys(legacyDomains)
const candidates = [
  {
    id: 'internetarchive',
    name: 'Internet Archive',
    category: 'digital archive',
    root: 'archive.org',
    urlClass: 'single-details-item',
    purpose: 'One finite, explicitly downloadable, rights-cleared audiovisual details item.',
    extractor: 'archive.org'
  },
  {
    id: 'jamendo',
    name: 'Jamendo',
    category: 'music',
    root: 'jamendo.com',
    urlClass: 'single-music-track',
    purpose: 'One public Music track with creator download permission and permitted acquisition.',
    extractor: 'Jamendo'
  }
]
const descriptors = candidates.map(({ id }) => platformRegistry.getPlatform(id))
const enabledIds = () => platformRegistry.listEnabledPlatforms().map(({ id }) => id)
const publicIds = () => platformRegistry.getPublicPlatforms().map(({ id }) => id)

// These strings identify no real media and are only supplied to offline admission code.
const fixtureUrl = (host) => 'https://' + host + '/step0520-offline-fixture'

function check(id, description, run) {
  test('INT-' + id + ' ' + description, run)
}

function fixture(overrides = {}) {
  return {
    id: 'fixture-provider',
    name: 'Fixture Provider',
    category: 'video',
    domainRoots: ['fixture.invalid'],
    enabled: false,
    productStatus: 'APPROVED_FOR_IMPLEMENTATION',
    candidateMetadata: {
      intendedUrlClass: { id: 'single-item', purpose: 'One synthetic item.' },
      documentedExtractor: { id: 'Fixture.audio', documentationVersion: '2026.10.21' },
      compatibilityStatus: 'NOT_TESTED'
    },
    ...overrides
  }
}

function successBody(platform) {
  return {
    success: true,
    data: {
      mediaItemId: 1,
      id: 'fixture-item',
      platform,
      sourceUrl: fixtureUrl(legacyDomains[platform]?.[0] ?? 'fixture.invalid'),
      title: 'Synthetic item',
      thumbnailUrl: null,
      durationSeconds: 42,
      videoQualities: [],
      audioOptions: [],
      availableFormats: { mp4Qualities: [], mp4Formats: [], audioFormats: [] }
    }
  }
}

check('001', 'legacy IDs and order', () => assert.deepEqual(enabledIds(), legacyIds))
check('002', 'eight operational roots', () => {
  assert.deepEqual(PLATFORM_DOMAINS, legacyDomains)
  assert.equal(Object.values(PLATFORM_DOMAINS).flat().length, 8)
})
for (const [index, scenario] of ['003', '004'].entries()) {
  check(scenario, 'candidate identity and reviewed root', () => {
    const { id, name, category, root } = candidates[index]
    const descriptor = descriptors[index]
    assert.deepEqual(
      [descriptor.id, descriptor.name, descriptor.category, descriptor.domainRoots, descriptor.aliases],
      [id, name, category, [root], []]
    )
  })
}
check('005', 'both candidates are disabled', () => {
  assert.deepEqual(descriptors.map(({ enabled }) => enabled), [false, false])
})
check('006', 'implementation approval status only', () => {
  for (const descriptor of descriptors) {
    assert.equal(descriptor.productStatus, 'APPROVED_FOR_IMPLEMENTATION')
  }
})
check('007', 'live compatibility remains blocked', () => {
  for (const descriptor of descriptors) {
    assert.equal(descriptor.candidateMetadata.compatibilityStatus, 'BLOCKED')
  }
})
check('008', 'intended class and its reviewed purpose', () => {
  for (const [index, { urlClass, purpose }] of candidates.entries()) {
    assert.deepEqual(descriptors[index].candidateMetadata.intendedUrlClass, { id: urlClass, purpose })
  }
})
check('009', 'documented extractor identities and pin', () => {
  for (const [index, { extractor }] of candidates.entries()) {
    assert.deepEqual(descriptors[index].candidateMetadata.documentedExtractor, {
      id: extractor,
      documentationVersion: '2026.10.21'
    })
  }
})
check('010', 'candidate metadata and status imply no activation approval', () => {
  for (const { enabled, productStatus, candidateMetadata } of descriptors) {
    assert.equal(enabled, false)
    assert.equal(productStatus, 'APPROVED_FOR_IMPLEMENTATION')
    assert.deepEqual(Object.keys(candidateMetadata), [
      'intendedUrlClass', 'documentedExtractor', 'compatibilityStatus'
    ])
  }
})

for (const [index, scenario] of ['011', '012'].entries()) {
  check(scenario, 'candidate excluded from enabled providers', () => {
    assert.equal(enabledIds().includes(candidates[index].id), false)
  })
}
check('013', 'candidates excluded from legacy maps', () => {
  assert.deepEqual(platformRegistry.legacyDomains, legacyDomains)
})
check('014', 'enabled-domain lookups return null', () => {
  for (const { id } of candidates) assert.equal(platformRegistry.getEnabledDomains(id), null)
})
check('015', 'both candidates excluded from projection', () => assert.deepEqual(publicIds(), legacyIds))
for (const [index, scenario] of ['016', '017'].entries()) {
  check(scenario, 'candidate root has no operational match', () => {
    assert.equal(platformRegistry.matchHostname(candidates[index].root), null)
  })
}
check('018', 'candidate subdomains have no operational match', () => {
  for (const { root } of candidates) assert.equal(platformRegistry.matchHostname('www.' + root), null)
})
check('019', 'detectPlatform excludes both candidate URLs', () => {
  for (const { root } of candidates) assert.equal(detectPlatform(fixtureUrl(root)), null)
})
check('020', 'implementation scope cannot enable either candidate', () => {
  for (const descriptor of descriptors) {
    assert.throws(() => createPlatformRegistry([{ ...descriptor, enabled: true }]), /enablement/)
    assert.throws(
      () => createPlatformRegistry([{ ...descriptor, productStatus: 'PRODUCTION_VERIFIED', enabled: true }]),
      /candidateMetadata requires a non-operational status/
    )
  }
})

check('021', 'duplicate candidate ID fails validation', () => {
  assert.throws(() => createPlatformRegistry([fixture(), fixture()]), /id is already registered/)
})
check('022', 'collision with legacy ID fails validation', () => {
  assert.throws(
    () => createPlatformRegistry([...PLATFORM_DEFINITIONS, fixture({ id: 'youtube' })]),
    /id is already registered/
  )
})
check('023', 'collision with legacy alias fails validation', () => {
  assert.throws(
    () => createPlatformRegistry([...PLATFORM_DEFINITIONS, fixture({ domainRoots: ['YOUTU.BE'] })]),
    /already owned/
  )
})
check('024', 'legacy and disabled candidate ownership overlap fails in either order', () => {
  const legacy = PLATFORM_DEFINITIONS[0]
  const candidate = fixture({ domainRoots: ['sub.youtube.com'] })
  for (const definitions of [[legacy, candidate], [candidate, legacy]]) {
    assert.throws(() => createPlatformRegistry(definitions), /overlapping domains/)
  }
})
check('025', 'malformed metadata container fails validation', () => {
  for (const candidateMetadata of [null, [], 'metadata']) {
    assert.throws(
      () => createPlatformRegistry([fixture({ candidateMetadata })]),
      /candidateMetadata must be an object/
    )
  }
})
check('026', 'malformed intended URL class fails validation', () => {
  for (const intendedUrlClass of [null, { id: 'bad class', purpose: 'One item' }, { id: 'item', purpose: ' ' }]) {
    const candidate = fixture()
    candidate.candidateMetadata.intendedUrlClass = intendedUrlClass
    assert.throws(() => createPlatformRegistry([candidate]), /intendedUrlClass/)
  }
})
check('027', 'malformed documented extractor fails validation', () => {
  for (const documentedExtractor of [
    [],
    { id: 'node -e', documentationVersion: '2026.10.21' },
    { id: 'Fixture', documentationVersion: 'latest' }
  ]) {
    const candidate = fixture()
    candidate.candidateMetadata.documentedExtractor = documentedExtractor
    assert.throws(() => createPlatformRegistry([candidate]), /documentedExtractor/)
  }
})
check('028', 'unverified candidate cannot claim a verified compatibility status', () => {
  const candidate = fixture()
  candidate.candidateMetadata.compatibilityStatus = 'VERIFIED'
  assert.throws(() => createPlatformRegistry([candidate]), /compatibilityStatus/)
})
check('029', 'normalized candidate data is copied, frozen and allowlisted', () => {
  const candidate = fixture()
  candidate.candidateMetadata.intendedUrlClass.command = 'fixture-only'
  const registry = createPlatformRegistry([candidate])
  const { candidateMetadata } = registry.getPlatform(candidate.id)
  candidate.candidateMetadata.intendedUrlClass.purpose = 'Changed'
  candidate.candidateMetadata.documentedExtractor.id = 'Changed'
  assert.equal(candidateMetadata.intendedUrlClass.purpose, 'One synthetic item.')
  assert.equal(candidateMetadata.intendedUrlClass.command, undefined)
  assert.equal(candidateMetadata.documentedExtractor.id, 'Fixture.audio')
  assert.throws(() => { candidateMetadata.intendedUrlClass.id = 'changed' }, TypeError)
  assert.throws(() => { candidateMetadata.documentedExtractor.id = 'changed' }, TypeError)
  assert.throws(() => { candidateMetadata.compatibilityStatus = 'VERIFIED' }, TypeError)
})
check('030', 'projection contains only legacy public fields', () => {
  const projected = platformRegistry.getPublicPlatforms()
  assert.deepEqual(projected.map(({ id }) => id), legacyIds)
  for (const item of projected) assert.deepEqual(Object.keys(item), ['id', 'name', 'category', 'domains'])
})

const platformSchemaSource = async () => {
  const source = await readFile(new URL('../docs/openapi.yaml', import.meta.url), 'utf8')
  const block = source.match(/^    AnalyzeMediaResponse:\r?$\n([\s\S]*?)(?=^    \w)/m)?.[1]
  assert.ok(block, 'AnalyzeMediaResponse must exist')
  const platform = block.match(/^ {12}platform:\r?$\n((?: {14}\S[^\r\n]*\r?\n)+)/m)?.[1]
  assert.ok(platform, 'AnalyzeMediaResponse.data.platform must exist')
  return platform
}

check('031', 'all legacy IDs satisfy the declared schema pattern', async () => {
  const schema = await platformSchemaSource()
  const pattern = new RegExp(schema.match(/pattern: '([^']+)'/)[1])
  for (const id of legacyIds) assert.match(id, pattern)
})
for (const [index, id] of legacyIds.entries()) {
  check(String(32 + index).padStart(3, '0'), id + ' success fixture', () => {
    assertMediaAnalyzeResponse(200, successBody(id))
  })
}
for (const [id, platform] of [['037', 'unknown'], ['038', 'internetarchive'], ['039', 'jamendo']]) {
  check(id, platform + ' rejected by the success contract', () => {
    assert.equal(isStablePlatformId(platform), true)
    assert.throws(() => assertMediaAnalyzeResponse(200, successBody(platform)), /enabled provider/)
  })
}
check('040', 'future enabled ID is structurally valid in an isolated registry', async () => {
  const id = 'future-provider_1'
  const isolated = createPlatformRegistry([{
    id,
    name: 'Future Provider',
    category: 'video',
    domainRoots: ['future.invalid'],
    enabled: true,
    productStatus: 'PRODUCTION_VERIFIED'
  }])
  const schema = await platformSchemaSource()
  assert.match(id, new RegExp(schema.match(/pattern: '([^']+)'/)[1]))
  assert.equal(isStablePlatformId(id), true)
  assert.equal(isolated.getPlatform(id).enabled, true)
  assert.equal(platformRegistry.getPlatform(id), null)
})
for (const [id, invalid] of [['041', 'YouTube'], ['042', 42], ['043', 'a'.repeat(51)]]) {
  check(id, 'invalid stable ID rejected by registry and success helper', () => {
    assert.equal(isStablePlatformId(invalid), false)
    assert.throws(() => createPlatformRegistry([fixture({ id: invalid })]), /stable lowercase identifier/)
    assert.throws(() => assertMediaAnalyzeResponse(200, successBody(invalid)), /platform must/)
  })
}
check('044', 'existing status, body and required field checks remain enforced', () => {
  const good = successBody('youtube')
  assert.throws(() => assertMediaAnalyzeResponse(201, good))
  assert.throws(() => assertMediaAnalyzeResponse(200, { ...good, success: false }))
  assert.throws(() => assertMediaAnalyzeResponse(200, { success: true, data: null }))
  for (const field of Object.keys(good.data)) {
    const body = successBody('youtube')
    delete body.data[field]
    assert.throws(() => assertMediaAnalyzeResponse(200, body), field)
  }
  for (const field of Object.keys(good.data.availableFormats)) {
    const body = successBody('youtube')
    delete body.data.availableFormats[field]
    assert.throws(() => assertMediaAnalyzeResponse(200, body), field)
  }
})
check('045', 'legacy response JSON shape and types are retained', async () => {
  const { analyzeMediaController } = await importFixtureController(true)
  const response = await invokeController(analyzeMediaController, {
    url: fixtureUrl('youtube.com'),
    platform: 'jamendo'
  })
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(JSON.stringify(response.body)), successBody('youtube'))
  assertMediaAnalyzeResponse(response.status, response.body)
})
check('046', 'analyze platform schema uses a constrained string and no enum', async () => {
  const platform = await platformSchemaSource()
  assert.match(platform, /type: string/)
  assert.doesNotMatch(platform, /enum:/)
  assert.match(platform, /minLength: 1/)
  assert.match(platform, /maxLength: 50/)
})
check('047', 'schema constraints and stable-ID validator agree on boundary fixtures', async () => {
  const schema = await platformSchemaSource()
  const minLength = Number(schema.match(/minLength: (\d+)/)[1])
  const maxLength = Number(schema.match(/maxLength: (\d+)/)[1])
  const pattern = new RegExp(schema.match(/pattern: '([^']+)'/)[1])
  for (const value of [
    ...legacyIds, ...candidates.map(({ id }) => id), 'future-id_1', 'a', 'a'.repeat(50),
    '', 'a'.repeat(51), 'A', 'a--b', 'a__b', 'a-', 'a\n', '1a', null, 42
  ]) {
    const schemaValid =
      typeof value === 'string' && value.length >= minLength &&
      value.length <= maxLength && pattern.test(value)
    assert.equal(isStablePlatformId(value), schemaValid, JSON.stringify(value))
  }
})
check('048', 'API reference explicitly describes candidates as disabled', async () => {
  const docs = await readFile(new URL('../docs/api-reference.md', import.meta.url), 'utf8')
  const note = docs.split(/\r?\n/).find((line) => line.includes('registered as disabled candidates'))
  assert.ok(note && note.includes('Internet Archive') && note.includes('Jamendo'))
  assert.match(note, /URLs remain unsupported/)
})

for (const [index, scenario] of ['049', '050'].entries()) {
  check(scenario, 'backend syntax rejects the disabled ' + candidates[index].id + ' root', () => {
    const { root } = candidates[index]
    assert.throws(() => validateMediaUrlSyntax(fixtureUrl(root)), { code: 'UNSUPPORTED_PLATFORM' })
  })
}

async function withFixtureModules(stubs, load) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const source = stubs.get(specifier)
      if (source !== undefined) {
        return {
          url: 'data:text/javascript,' + encodeURIComponent(source),
          format: 'module',
          shortCircuit: true
        }
      }
      return nextResolve(specifier, context)
    }
  })
  try {
    return await load()
  } finally {
    hooks.deregister()
  }
}

const persistenceImport = '../services/mediaItemService.js'
const controllerUrl = new URL('../src/main/backend/controllers/mediaAnalyzerController.js', import.meta.url)
const analyzerUrl = '../src/main/backend/services/mediaAnalyzerService.js'
const executableGuard = [
  'export function resolveYtDlpPath() { throw Error("Unexpected tool resolution") }',
  'export function resolveJavaScriptRuntimeOption() { throw Error("Unexpected tool resolution") }'
].join('\n')

async function importFixtureController(success) {
  const url = new URL(controllerUrl)
  // Load independent controller bindings for the success and rejection fixtures.
  url.searchParams.set('fixture', success ? 'success' : 'rejection')
  const stubs = new Map([
    ['./executablePathService.js', executableGuard],
    [persistenceImport, success
      ? 'export async function saveMediaItem() { return { id: 1 } }'
      : 'export async function saveMediaItem() { throw Error("Unexpected persistence") }']
  ])
  if (success) {
    const { data } = successBody('youtube')
    const expectedUrl = JSON.stringify(data.sourceUrl)
    delete data.mediaItemId
    stubs.set('../services/mediaUrlSecurityService.js',
      `export async function validateMediaUrl(url) {
        if (url !== ${expectedUrl}) throw Error('Unexpected validation input')
        return { sourceUrl: url }
      }`)
    stubs.set('../services/mediaAnalyzerService.js',
      `export async function analyzeMedia(url) {
        if (url !== ${expectedUrl}) throw Error('Unexpected analysis input')
        return ${JSON.stringify(data)}
      }`)
  }
  return withFixtureModules(stubs, () => import(url.href))
}

async function invokeController(controller, body) {
  const response = {
    status(code) {
      this.statusCode = code
      return this
    },
    json(value) {
      return { status: this.statusCode, body: value }
    }
  }
  return controller({ body }, response, (error) => { throw error })
}

for (const [index, scenario] of ['051', '052'].entries()) {
  check(scenario, 'actual analyzer and controller reject disabled ' + candidates[index].id, async (t) => {
    const lookup = t.mock.method(dns.promises, 'lookup', () => {
      throw Error('Unexpected DNS request')
    })
    const url = fixtureUrl(candidates[index].root)
    const { analyzeMedia } = await withFixtureModules(
      new Map([['./executablePathService.js', executableGuard]]),
      () => import(analyzerUrl)
    )
    await assert.rejects(() => analyzeMedia(url), { code: 'INVALID_URL' })
    const { analyzeMediaController } = await importFixtureController(false)
    const response = await invokeController(analyzeMediaController, { url, platform: 'youtube' })
    assert.equal(response.status, 400)
    assert.equal(response.body.code, 'UNSUPPORTED_PLATFORM')
    assert.equal(response.body.success, false)
    assert.equal(lookup.mock.callCount(), 0)
  })
}

check('053', 'unregistered hostname remains unsupported', () => {
  assert.throws(() => validateMediaUrlSyntax(fixtureUrl('unknown.invalid')), { code: 'UNSUPPORTED_PLATFORM' })
})
check('054', 'all eight legacy URLs are allowed by syntax validation', () => {
  for (const [id, roots] of Object.entries(legacyDomains)) {
    for (const host of roots) assert.equal(validateMediaUrlSyntax(fixtureUrl(host)).platform, id)
  }
})
for (const [id, input, code] of [
  ['055', 'https://fixture:fixture@youtube.com/item', 'DISALLOWED_USERINFO'],
  ['056', 'https://youtube.com:8443/item', 'DISALLOWED_PORT'],
  ['057', 'https://127.0.0.1/item', 'PRIVATE_DESTINATION'],
  ['058', 'ftp://youtube.com/item', 'UNSUPPORTED_SCHEME']
]) {
  check(id, code + ' preserved', () => {
    assert.throws(() => validateMediaUrlSyntax(input), { code })
  })
}
check('059', 'legacy exports resolve at their existing import path', async () => {
  const manager = await import('../src/main/backend/providers/providerManager.js')
  assert.equal(manager.PLATFORM_DOMAINS, PLATFORM_DOMAINS)
  assert.equal(manager.detectPlatform, detectPlatform)
})
check('060', 'legacy domain map and its arrays remain immutable', () => {
  assert.deepEqual(PLATFORM_DOMAINS, legacyDomains)
  assert.throws(() => { PLATFORM_DOMAINS.youtube = [] }, TypeError)
  assert.throws(() => PLATFORM_DOMAINS.twitter.push('other.invalid'), TypeError)
})
check('061', 'projection contains exactly the five legacy entries', () => assert.deepEqual(publicIds(), legacyIds))
check('062', 'legacy projection keys and values remain compatible', () => {
  for (const entry of platformRegistry.getPublicPlatforms()) {
    assert.deepEqual(Object.keys(entry), ['id', 'name', 'category', 'domains'])
    assert.deepEqual(entry.domains, legacyDomains[entry.id])
  }
})
check('063', 'x.com alias retains the twitter ID', () => {
  assert.equal(detectPlatform(fixtureUrl('x.com')), 'twitter')
  assert.equal(platformRegistry.getPlatform('x'), null)
})
check('064', 'renderer and backend still agree on ordinary legacy subdomains', () => {
  for (const { id, name, domains } of platformRegistry.getPublicPlatforms()) {
    for (const root of domains) {
      const url = fixtureUrl('www.' + root)
      assert.equal(validateMediaUrlSyntax(url).platform, id)
      assert.deepEqual(validateMediaUrlInput(url).platform, { id, name })
    }
  }
})
check('065', 'seven definitions yield only the five enabled legacy entries', () => {
  assert.deepEqual(PLATFORM_DEFINITIONS.map(({ id }) => id), [...legacyIds, ...candidates.map(({ id }) => id)])
  assert.deepEqual(enabledIds(), legacyIds)
})
check('068', 'an unregistered exact root and deceptive subdomain both fail admission', () => {
  for (const root of ['generic.invalid', 'youtube.com.generic.invalid']) {
    const url = fixtureUrl(root)
    assert.equal(detectPlatform(url), null)
    assert.throws(() => validateMediaUrlSyntax(url), { code: 'UNSUPPORTED_PLATFORM' })
  }
})
