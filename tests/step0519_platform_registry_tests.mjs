import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import {
  PLATFORM_DOMAINS,
  detectPlatform
} from '../src/main/backend/providers/providerManager.js'
import {
  createPlatformRegistry,
  platformRegistry
} from '../src/main/backend/providers/platformRegistry/platformRegistry.js'
import {
  validateMediaUrl,
  validateMediaUrlSyntax
} from '../src/main/backend/services/mediaUrlSecurityService.js'
import { validateMediaUrlInput } from '../src/renderer/src/utils/mediaUrlInput.js'

const expectedDomains = {
  youtube: ['youtube.com', 'youtu.be'],
  facebook: ['facebook.com', 'fb.watch'],
  instagram: ['instagram.com'],
  tiktok: ['tiktok.com'],
  twitter: ['twitter.com', 'x.com']
}

function candidate(overrides = {}) {
  return {
    id: 'sample',
    name: 'Sample',
    category: 'video',
    domainRoots: ['sample.invalid'],
    productStatus: 'CANDIDATE',
    ...overrides
  }
}

const detectorCases = [
  ['001', 'YouTube canonical domain', 'https://youtube.com/watch', 'youtube'],
  ['002', 'YouTube subdomain', 'https://www.youtube.com/watch', 'youtube'],
  ['003', 'YouTube alias', 'https://youtu.be/item', 'youtube'],
  ['004', 'Facebook canonical domain', 'https://facebook.com/item', 'facebook'],
  ['005', 'Facebook subdomain', 'https://m.facebook.com/item', 'facebook'],
  ['006', 'Facebook alias', 'https://fb.watch/item', 'facebook'],
  ['007', 'Instagram domain', 'https://instagram.com/item', 'instagram'],
  ['008', 'TikTok domain', 'https://tiktok.com/item', 'tiktok'],
  ['009', 'TikTok subdomain', 'https://vm.tiktok.com/item', 'tiktok'],
  ['010', 'Twitter canonical domain', 'https://twitter.com/item', 'twitter'],
  ['011', 'X alias', 'https://x.com/item', 'twitter'],
  ['013', 'uppercase host', 'https://WWW.INSTAGRAM.COM/item', 'instagram'],
  ['015', 'trimmed input', '  https://youtube.com/watch  ', 'youtube'],
  ['017', 'empty input', '', null],
  ['018', 'whitespace input', '  \t ', null],
  ['019', 'non-string input', { url: 'https://youtube.com/watch' }, null],
  ['020', 'malformed URL', 'https://', null],
  ['021', 'unsupported scheme', 'ftp://youtube.com/item', null],
  ['022', 'unrecognized hostname', 'https://other.invalid/item', null],
  ['023', 'deceptive prefix', 'https://notyoutube.com/item', null],
  ['024', 'deceptive suffix', 'https://youtube.com.example.invalid/item', null],
  ['025', 'literal IP', 'https://127.0.0.1/item', null]
]

function check(id, description, run) {
  test(`REG-${id} ${description}`, run)
}

for (const [id, description, input, expected] of detectorCases) {
  check(id, description, () => assert.equal(detectPlatform(input), expected))
}

check('012', 'stable twitter ID', () => {
  assert.equal(platformRegistry.getPlatform('twitter').id, 'twitter')
  assert.equal(platformRegistry.getPlatform('x'), null)
})
check('014', 'HTTP and HTTPS are both accepted', () => {
  for (const scheme of ['http', 'https']) {
    assert.equal(detectPlatform(`${scheme}://youtube.com/watch`), 'youtube')
  }
})
check('016', 'exact legacy map shape and order', () => {
  assert.deepEqual(PLATFORM_DOMAINS, expectedDomains)
  assert.deepEqual(Object.keys(PLATFORM_DOMAINS), Object.keys(expectedDomains))
})
check('026', 'independent normalization is characterized for Step 05.21', () => {
  const url = 'https://youtube.com./watch'
  assert.equal(detectPlatform(url), null)
  assert.equal(validateMediaUrlSyntax(url).platform, 'youtube')
})

check('027', 'duplicate IDs are rejected', () => {
  assert.throws(
    () => createPlatformRegistry([candidate(), candidate({ domainRoots: ['other.invalid'] })]),
    /id is already registered/
  )
})
check('028', 'invalid or missing IDs are rejected', () => {
  for (const id of [undefined, '', 'Sample', 'not a name', 'a'.repeat(51)]) {
    assert.throws(() => createPlatformRegistry([candidate({ id })]), /stable lowercase identifier/)
  }
})
check('029', 'missing display name is rejected', () => {
  assert.throws(
    () => createPlatformRegistry([candidate({ name: '   ' })]),
    /name must be a nonempty string/
  )
})
check('030', 'invalid collections, malformed hosts and local names are rejected', () => {
  for (const domainRoots of [undefined, [], [null], [''], ['bad-.invalid'], Array(1)]) {
    assert.throws(() => createPlatformRegistry([candidate({ domainRoots })]), TypeError)
  }
  for (const host of [
    'sample.invalid/path', 'sample.invalid?x=1', 'sample.invalid#x', 'name@sample.invalid',
    'sample.invalid:80', '127.0.0.1', '[::1]', 'localhost', 'item.localhost', 'item.home.arpa',
    'item.local', 'item.internal', 'sample.invalid.'
  ]) {
    assert.throws(
      () => createPlatformRegistry([candidate({ domainRoots: [host] })]),
      /invalid domain name/
    )
  }
  assert.throws(() => createPlatformRegistry([candidate({ aliases: null })]), /aliases must be an array/)
  assert.throws(
    () => createPlatformRegistry([candidate({ aliases: ['SAMPLE.INVALID'] })]),
    /duplicate domain/
  )
  assert.throws(
    () => createPlatformRegistry([candidate({ category: '' })]),
    /category must be a nonempty string/
  )
  assert.throws(() => createPlatformRegistry(null), /must be an array/)
})
check('031', 'wildcard domain is rejected', () => {
  assert.throws(
    () => createPlatformRegistry([candidate({ domainRoots: ['*.sample.invalid'] })]),
    /invalid domain name/
  )
})
check('032', 'URL scheme in a domain is rejected without echoing it', () => {
  assert.throws(
    () => createPlatformRegistry([candidate({ domainRoots: ['https://sample.invalid'] })]),
    (error) => error.message.includes('invalid domain name') && !error.message.includes('sample.invalid')
  )
})
check('033', 'case-insensitive domain ownership conflict is rejected', () => {
  const other = candidate({ id: 'other', domainRoots: ['other.invalid'], aliases: ['SAMPLE.INVALID'] })
  assert.throws(() => createPlatformRegistry([candidate(), other]), /owned by another provider/)
})
check('034', 'cross-provider parent and subdomain overlap is rejected in either order', () => {
  const parent = candidate()
  const child = candidate({ id: 'child', domainRoots: ['sub.sample.invalid'] })
  for (const definitions of [[parent, child], [child, parent]]) {
    assert.throws(() => createPlatformRegistry(definitions), /overlapping domains/)
  }
})
check('035', 'invalid enabled values are rejected', () => {
  for (const enabled of ['true', 1, null]) {
    assert.throws(
      () => createPlatformRegistry([candidate({ enabled })]),
      /enabled must be a boolean/
    )
  }
})
check('036', 'invalid status and invalid enablement combination are rejected', () => {
  assert.throws(
    () => createPlatformRegistry([candidate({ productStatus: 'UNKNOWN' })]),
    /productStatus is not recognized/
  )
  for (const productStatus of ['CANDIDATE', 'CONDITIONAL', 'APPROVED_FOR_IMPLEMENTATION', 'DEFERRED']) {
    assert.throws(
      () => createPlatformRegistry([candidate({ enabled: true, productStatus })]),
      /does not permit enablement/
    )
  }
})

const disabled = createPlatformRegistry([candidate({ enabled: false })])
check('037', 'disabled definition does not match hosts', () => {
  assert.equal(disabled.matchHostname('sample.invalid'), null)
  assert.equal(disabled.matchHostname('sub.sample.invalid'), null)
  assert.equal(detectPlatform('https://sample.invalid/item'), null)
})
check('038', 'disabled domains are absent from operational maps', () => {
  assert.deepEqual(disabled.legacyDomains, {})
  assert.equal(disabled.getEnabledDomains('sample'), null)
})
check('039', 'disabled definition is absent from projection', () => {
  assert.deepEqual(disabled.getPublicPlatforms(), [])
})
check('040', 'implementation approval does not default to enabled', () => {
  const registry = createPlatformRegistry([candidate({ productStatus: 'APPROVED_FOR_IMPLEMENTATION' })])
  assert.equal(registry.getPlatform('sample').enabled, false)
  assert.equal(registry.matchHostname('sample.invalid'), null)
})
check('041', 'only the five legacy providers are enabled in production configuration', () => {
  assert.deepEqual(platformRegistry.listEnabledPlatforms().map(({ id }) => id), Object.keys(expectedDomains))
})

check('042', 'public projection preserves stable IDs', () => {
  assert.deepEqual(platformRegistry.getPublicPlatforms().map(({ id }) => id), Object.keys(expectedDomains))
})
check('043', 'public projection preserves display names', () => {
  assert.deepEqual(
    platformRegistry.getPublicPlatforms().map(({ name }) => name),
    ['YouTube', 'Facebook', 'Instagram', 'TikTok', 'X (Twitter)']
  )
})
check('044', 'public projection is JSON serializable', () => {
  const projection = platformRegistry.getPublicPlatforms()
  assert.deepEqual(JSON.parse(JSON.stringify(projection)), projection)
})
check('045', 'projection follows declaration order deterministically', () => {
  const second = candidate({ id: 'second', domainRoots: ['second.invalid'], enabled: true, productStatus: 'EXISTING_SUPPORTED' })
  const first = candidate({ id: 'first', domainRoots: ['first.invalid'], enabled: true, productStatus: 'EXISTING_SUPPORTED' })
  const build = () => createPlatformRegistry([second, first]).getPublicPlatforms()
  assert.deepEqual(build().map(({ id }) => id), ['second', 'first'])
  assert.deepEqual(build(), build())
})
check('046', 'public projection only exposes allowlisted fields', () => {
  const registry = createPlatformRegistry([
    candidate({ enabled: true, productStatus: 'EXISTING_SUPPORTED', internalNotes: 'fixture-only' })
  ])
  assert.deepEqual(registry.getPublicPlatforms(), [
    { id: 'sample', name: 'Sample', category: 'video', domains: ['sample.invalid'] }
  ])
})
check('047', 'projection and legacy map cannot mutate authoritative data', () => {
  const definition = candidate({ enabled: true, productStatus: 'EXISTING_SUPPORTED' })
  const registry = createPlatformRegistry([definition])
  const projection = registry.getPublicPlatforms()
  definition.domainRoots[0] = 'changed.invalid'
  assert.throws(() => { projection[0].name = 'Changed' }, TypeError)
  assert.throws(() => projection[0].domains.push('changed.invalid'), TypeError)
  assert.throws(() => projection.pop(), TypeError)
  assert.throws(() => { registry.legacyDomains.sample = [] }, TypeError)
  assert.equal(registry.matchHostname('sample.invalid'), 'sample')
  assert.equal(registry.matchHostname('changed.invalid'), null)
})
check('048', 'unknown registry lookups return null', () => {
  for (const id of ['missing', '__proto__', 'constructor']) {
    assert.equal(platformRegistry.getPlatform(id), null)
    assert.equal(platformRegistry.getEnabledDomains(id), null)
  }
})

check('049', 'existing providerManager import and exports', async () => {
  const legacy = await import('../src/main/backend/providers/providerManager.js')
  assert.equal(legacy.detectPlatform, detectPlatform)
  assert.equal(legacy.PLATFORM_DOMAINS, PLATFORM_DOMAINS)
})
check('050', 'legacy domains remain readable by existing consumers', () => {
  for (const [id, domains] of Object.entries(expectedDomains)) {
    assert.equal(Array.isArray(PLATFORM_DOMAINS[id]), true)
    assert.deepEqual(PLATFORM_DOMAINS[id], domains)
    assert.deepEqual(platformRegistry.getEnabledDomains(id), domains)
  }
})
check('051', 'detectPlatform returns plain ID or null', () => {
  assert.equal(detectPlatform('https://x.com/item'), 'twitter')
  assert.equal(detectPlatform(null), null)
})
check('052', 'backend syntax validation accepts all eight provider domains', () => {
  for (const [id, domains] of Object.entries(expectedDomains)) {
    for (const hostname of domains) {
      const sourceUrl = `https://${hostname}/item`
      assert.deepEqual(validateMediaUrlSyntax(sourceUrl), { sourceUrl, platform: id, hostname })
    }
  }
})
check('053', 'backend rejects unsupported domains and unsafe syntax with existing codes', () => {
  assert.throws(
    () => validateMediaUrlSyntax('https://example.invalid/item'),
    { code: 'UNSUPPORTED_PLATFORM' }
  )
  assert.throws(() => validateMediaUrlSyntax('ftp://youtube.com/item'), { code: 'UNSUPPORTED_SCHEME' })
  for (const input of ['https://youtube.com/a\u0000b', `https://youtube.com/${'a'.repeat(2048)}`]) {
    assert.throws(() => validateMediaUrlSyntax(input), { code: 'INVALID_URL' })
  }
})
check('054', 'local/private addresses and mocked private DNS remain rejected', async () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]', '192.168.1.10']) {
    assert.throws(() => validateMediaUrlSyntax(`https://${host}/item`), { code: 'PRIVATE_DESTINATION' })
  }
  const dnsLookup = async (hostname) => {
    assert.equal(hostname, 'youtube.com')
    return [{ address: '127.0.0.1', family: 4 }]
  }
  await assert.rejects(
    () => validateMediaUrl('https://youtube.com/item', { dnsLookup }),
    { code: 'PRIVATE_DESTINATION' }
  )
})
check('055', 'embedded credentials remain rejected', () => {
  assert.throws(
    () => validateMediaUrlSyntax('https://fixture:fixture@youtube.com/item'),
    { code: 'DISALLOWED_USERINFO' }
  )
})
check('056', 'nonstandard port remains rejected', () => {
  assert.throws(
    () => validateMediaUrlSyntax('https://youtube.com:8443/item'),
    { code: 'DISALLOWED_PORT' }
  )
})
check('057', 'backend and renderer agree on ordinary legacy hosts and names', () => {
  for (const { id, name, domains } of platformRegistry.getPublicPlatforms()) {
    for (const domain of domains) {
      const url = `https://www.${domain}/item`
      assert.equal(validateMediaUrlSyntax(url).platform, id)
      const result = validateMediaUrlInput(url)
      assert.equal(result.valid, true)
      assert.deepEqual(result.platform, { id, name })
    }
  }
})
check('058', 'actual analyzer import uses existing detector before tool resolution', async () => {
  // This scoped Electron stub allows the actual analyzer to load without a running app.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') {
        return {
          url: 'data:text/javascript,export const app = {}',
          format: 'module',
          shortCircuit: true
        }
      }
      return nextResolve(specifier, context)
    }
  })
  try {
    const { analyzeMedia } = await import('../src/main/backend/services/mediaAnalyzerService.js')
    await assert.rejects(() => analyzeMedia('https://sample.invalid/item'), { code: 'INVALID_URL' })
  } finally {
    hooks.deregister()
  }
})
