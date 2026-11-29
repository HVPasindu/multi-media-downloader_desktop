import { platformRegistry } from './platformRegistry/platformRegistry.js'

export const PLATFORM_DOMAINS = platformRegistry.legacyDomains

export function detectPlatform(sourceUrl) {
  // Check whether URL is a valid string
  if (typeof sourceUrl !== 'string' || !sourceUrl.trim()) {
    return null
  }

  let parsedUrl

  try {
    parsedUrl = new URL(sourceUrl.trim())
  } catch {
    return null
  }

  // Only allow HTTP and HTTPS links
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    return null
  }

  return platformRegistry.matchHostname(parsedUrl.hostname.toLowerCase())
}
