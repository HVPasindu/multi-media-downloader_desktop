const documentationVersion = '2026.10.21'

export const CANDIDATE_PLATFORMS = [
  {
    id: 'internetarchive',
    name: 'Internet Archive',
    category: 'digital archive',
    domainRoots: ['archive.org'],
    enabled: false,
    productStatus: 'APPROVED_FOR_IMPLEMENTATION',
    candidateMetadata: {
      intendedUrlClass: {
        id: 'single-details-item',
        purpose: 'One finite, explicitly downloadable, rights-cleared audiovisual details item.'
      },
      documentedExtractor: { id: 'archive.org', documentationVersion },
      compatibilityStatus: 'BLOCKED'
    }
  },
  {
    id: 'jamendo',
    name: 'Jamendo',
    category: 'music',
    domainRoots: ['jamendo.com'],
    enabled: false,
    productStatus: 'APPROVED_FOR_IMPLEMENTATION',
    candidateMetadata: {
      intendedUrlClass: {
        id: 'single-music-track',
        purpose: 'One public Music track with creator download permission and permitted acquisition.'
      },
      documentedExtractor: { id: 'Jamendo', documentationVersion },
      compatibilityStatus: 'BLOCKED'
    }
  }
]
