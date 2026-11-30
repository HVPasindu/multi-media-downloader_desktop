import { CANDIDATE_PLATFORMS } from './candidatePlatforms.js'

export const PLATFORM_DEFINITIONS = [
  {
    id: 'youtube',
    name: 'YouTube',
    category: 'video',
    domainRoots: ['youtube.com'],
    aliases: ['youtu.be'],
    enabled: true,
    productStatus: 'EXISTING_SUPPORTED'
  },
  {
    id: 'facebook',
    name: 'Facebook',
    category: 'social',
    domainRoots: ['facebook.com'],
    aliases: ['fb.watch'],
    enabled: true,
    productStatus: 'EXISTING_SUPPORTED'
  },
  {
    id: 'instagram',
    name: 'Instagram',
    category: 'social',
    domainRoots: ['instagram.com'],
    enabled: true,
    productStatus: 'EXISTING_SUPPORTED'
  },
  {
    id: 'tiktok',
    name: 'TikTok',
    category: 'short-video',
    domainRoots: ['tiktok.com'],
    enabled: true,
    productStatus: 'EXISTING_SUPPORTED'
  },
  {
    id: 'twitter',
    name: 'X (Twitter)',
    category: 'social',
    domainRoots: ['twitter.com'],
    aliases: ['x.com'],
    enabled: true,
    productStatus: 'EXISTING_SUPPORTED'
  },
  ...CANDIDATE_PLATFORMS
]
