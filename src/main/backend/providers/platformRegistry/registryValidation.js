import { normalizeCandidateMetadata } from './candidateMetadata.js'

const PLATFORM_ID = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const LOCAL_DOMAIN_ROOTS = ['localhost', 'local', 'internal', 'lan', 'home', 'localdomain', 'home.arpa']

const ENABLED_STATUSES = new Set(['EXISTING_SUPPORTED', 'PRODUCTION_VERIFIED'])
const PRODUCT_STATUSES = new Set([
  ...ENABLED_STATUSES,
  'CANDIDATE',
  'CONDITIONAL',
  'DEFERRED',
  'EXCLUDED',
  'APPROVED_FOR_IMPLEMENTATION'
])

function invalidDefinition(index, field, reason) {
  return new TypeError(`Platform definition ${index + 1}: ${field} ${reason}`)
}

export function isStablePlatformId(id) {
  return typeof id === 'string' && id.length <= 50 && PLATFORM_ID.test(id)
}

function isDomainName(domain) {
  if (domain.length > 253) return false

  const labels = domain.split('.')
  // Require a DNS name, including a letter-led final label to exclude numeric IP forms.
  if (labels.length < 2 || !/^[a-z]/.test(labels.at(-1))) return false
  if (!labels.every((label) => DNS_LABEL.test(label))) return false

  return !LOCAL_DOMAIN_ROOTS.some((root) => domain === root || domain.endsWith(`.${root}`))
}

function normalizeDomains(domains, index, field, required) {
  if (!Array.isArray(domains)) throw invalidDefinition(index, field, 'must be an array')
  if (required && domains.length === 0) {
    throw invalidDefinition(index, field, 'must include at least one domain')
  }

  return Object.freeze(
    // Array.from also visits holes in sparse configuration arrays.
    Array.from(domains, (domain) => {
      const normalized = typeof domain === 'string' ? domain.toLowerCase() : ''
      if (!isDomainName(normalized)) {
        throw invalidDefinition(index, field, 'contains an invalid domain name')
      }
      return normalized
    })
  )
}

export function normalizePlatformDefinitions(definitions) {
  if (!Array.isArray(definitions)) throw new TypeError('Platform definitions must be an array')

  const ids = new Set()
  const domainOwners = new Map()
  const platforms = Array.from(definitions, (definition, index) => {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      throw invalidDefinition(index, 'descriptor', 'must be an object')
    }

    const {
      id,
      name,
      category,
      aliases: aliasDomains = [],
      enabled = false,
      productStatus
    } = definition
    if (!isStablePlatformId(id)) {
      throw invalidDefinition(
        index,
        'id',
        'must be a stable lowercase identifier of at most 50 characters'
      )
    }
    if (ids.has(id)) throw invalidDefinition(index, 'id', 'is already registered')
    ids.add(id)

    if (typeof name !== 'string' || !name.trim()) {
      throw invalidDefinition(index, 'name', 'must be a nonempty string')
    }
    if (typeof category !== 'string' || !category.trim()) {
      throw invalidDefinition(index, 'category', 'must be a nonempty string')
    }
    if (typeof enabled !== 'boolean') throw invalidDefinition(index, 'enabled', 'must be a boolean')
    if (!PRODUCT_STATUSES.has(productStatus)) {
      throw invalidDefinition(index, 'productStatus', 'is not recognized')
    }
    if (enabled && !ENABLED_STATUSES.has(productStatus)) {
      throw invalidDefinition(index, 'productStatus', 'does not permit enablement')
    }

    const domainRoots = normalizeDomains(definition.domainRoots, index, 'domainRoots', true)
    const aliases = normalizeDomains(aliasDomains, index, 'aliases', false)

    for (const domain of [...domainRoots, ...aliases]) {
      const owner = domainOwners.get(domain)
      if (owner === id) throw invalidDefinition(index, 'domains', 'contain a duplicate domain')
      if (owner) {
        throw invalidDefinition(index, 'domains', 'include a domain already owned by another provider')
      }
      domainOwners.set(domain, id)
    }

    const platform = {
      id,
      name: name.trim(),
      category: category.trim(),
      domainRoots,
      aliases,
      enabled,
      productStatus
    }

    if (definition.candidateMetadata !== undefined) {
      if (enabled || ENABLED_STATUSES.has(productStatus)) {
        throw invalidDefinition(index, 'candidateMetadata', 'requires a non-operational status')
      }
      platform.candidateMetadata = normalizeCandidateMetadata(definition.candidateMetadata, index)
    }

    return Object.freeze(platform)
  })

  // Reserve disabled domains too. A future enablement must not introduce an ownership overlap.
  for (const [domain, owner] of domainOwners) {
    for (let dot = domain.indexOf('.'); dot !== -1; dot = domain.indexOf('.', dot + 1)) {
      const parentOwner = domainOwners.get(domain.slice(dot + 1))
      if (parentOwner && parentOwner !== owner) {
        throw new TypeError(
          'Platform definitions contain overlapping domains owned by different providers'
        )
      }
    }
  }

  return Object.freeze(platforms)
}
