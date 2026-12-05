import { PLATFORM_DEFINITIONS } from './platformDefinitions.js'
import { normalizePlatformDefinitions } from './registryValidation.js'

export function createPlatformRegistry(definitions) {
  const platforms = normalizePlatformDefinitions(definitions)
  const byId = new Map(platforms.map((platform) => [platform.id, platform]))
  const enabledPlatforms = Object.freeze(platforms.filter((platform) => platform.enabled))
  const legacyDomains = Object.freeze(
    Object.fromEntries(
      enabledPlatforms.map(({ id, domainRoots, aliases }) => [
        id,
        Object.freeze([...domainRoots, ...aliases])
      ])
    )
  )
  const enabledDomains = Object.entries(legacyDomains)
  const publicPlatforms = Object.freeze(
    enabledPlatforms.map(({ id, name, category }) =>
      Object.freeze({ id, name, category, domains: legacyDomains[id] })
    )
  )

  return Object.freeze({
    getPlatform(id) {
      return byId.get(id) ?? null
    },
    listEnabledPlatforms() {
      return enabledPlatforms
    },
    getEnabledDomains(id) {
      return byId.get(id)?.enabled ? legacyDomains[id] : null
    },
    legacyDomains,
    matchHostname(hostname) {
      if (typeof hostname !== 'string' || !hostname) return null

      // Callers retain their existing URL parsing and hostname normalization rules.
      for (const [id, domains] of enabledDomains) {
        if (domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) {
          return id
        }
      }

      return null
    },
    getPublicPlatforms() {
      return publicPlatforms
    }
  })
}

export const platformRegistry = createPlatformRegistry(PLATFORM_DEFINITIONS)
