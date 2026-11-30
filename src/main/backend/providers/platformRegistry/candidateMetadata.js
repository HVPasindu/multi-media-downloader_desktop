const CLASS_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const EXTRACTOR_ID = /^[a-z0-9]+(?:[.:_-][a-z0-9]+)*$/i
const DOCUMENTATION_VERSION = /^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/
const COMPATIBILITY_STATUSES = new Set(['NOT_TESTED', 'BLOCKED'])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeCandidateMetadata(metadata, index) {
  const prefix = `Platform definition ${index + 1}: candidateMetadata`
  if (!isRecord(metadata)) throw new TypeError(`${prefix} must be an object`)

  const { intendedUrlClass, documentedExtractor, compatibilityStatus } = metadata
  if (
    !isRecord(intendedUrlClass) ||
    typeof intendedUrlClass.id !== 'string' ||
    !CLASS_ID.test(intendedUrlClass.id) ||
    typeof intendedUrlClass.purpose !== 'string' ||
    !intendedUrlClass.purpose.trim()
  ) {
    throw new TypeError(`${prefix}.intendedUrlClass must have a stable ID and nonempty purpose`)
  }
  if (
    !isRecord(documentedExtractor) ||
    typeof documentedExtractor.id !== 'string' ||
    !EXTRACTOR_ID.test(documentedExtractor.id) ||
    typeof documentedExtractor.documentationVersion !== 'string' ||
    !DOCUMENTATION_VERSION.test(documentedExtractor.documentationVersion)
  ) {
    throw new TypeError(`${prefix}.documentedExtractor must have an ID and pinned version`)
  }
  if (!COMPATIBILITY_STATUSES.has(compatibilityStatus)) {
    throw new TypeError(`${prefix}.compatibilityStatus must be NOT_TESTED or BLOCKED`)
  }

  // Candidate metadata is descriptive only. Retain the reviewed scalar fields, not input objects.
  return Object.freeze({
    intendedUrlClass: Object.freeze({
      id: intendedUrlClass.id,
      purpose: intendedUrlClass.purpose.trim()
    }),
    documentedExtractor: Object.freeze({
      id: documentedExtractor.id,
      documentationVersion: documentedExtractor.documentationVersion
    }),
    compatibilityStatus
  })
}
