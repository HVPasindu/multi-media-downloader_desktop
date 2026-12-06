const SOFTWARE = 'libx264'

const candidates = {
  h264_qsv: ['-preset', 'medium', '-global_quality', '19', '-pix_fmt', 'nv12'],
  h264_nvenc: ['-preset', 'p4', '-rc', 'vbr', '-cq', '19', '-b:v', '0', '-pix_fmt', 'yuv420p'],
  h264_amf: ['-quality', 'balanced', '-rc', 'cqp', '-qp_i', '19', '-qp_p', '19', '-pix_fmt', 'nv12']
}
const names = Object.keys(candidates)

const qualifiedStages = [
  'compiled', 'deviceKnown', 'driverAvailable', 'initialized', 'encoded',
  'outputVerified', 'qualityVerified', 'performanceQualified', 'resourcesQualified'
]

export function editingSoftwareArgs(threads = 4, { picture, decoder, filters } = {}) {
  // D1.1 qualified fast for the 720p VP9 video-only encode with an AAC copy.
  const useFast = threads === 4 && decoder === 4 && filters === 1 && picture?.codec_name === 'vp9' &&
    picture.width === 1280 && picture.height === 720 && picture.pix_fmt === 'yuv420p' &&
    picture.r_frame_rate === '24/1' && picture.avg_frame_rate === '24/1'
  return ['-c:v', SOFTWARE, '-preset', useFast ? 'fast' : 'medium', '-crf', '19', '-pix_fmt', 'yuv420p',
    '-fps_mode', 'passthrough', '-threads:v', String(threads)]
}

// Compiled registration is one input to qualification and never opens a device.
export function readCompiledEditingEncoders(text) {
  const detected = new Set()
  for (const line of text.split(/\r?\n/)) {
    const name = /^\s*V[.A-Z]{5}\s+(\w+)\s/.exec(line)?.[1]
    if (name === SOFTWARE || names.includes(name)) detected.add(name)
  }
  return [SOFTWARE, ...names].map((name) => ({ name, compiled: detected.has(name) }))
}

// Evidence is supplied by isolated qualification. List order is the caller's measured order.
// Production has no hardware qualification source in Phase D.
export function selectQualifiedEditingEncoder(evidence, profile, runtimeIdentity) {
  if (!runtimeIdentity || !profile || !Number.isSafeInteger(profile.width) ||
      !Number.isSafeInteger(profile.height) || !Number.isFinite(profile.frameRate) ||
      profile.width <= 0 || profile.height <= 0 || profile.frameRate <= 0) return SOFTWARE
  return evidence.find((candidate) => names.includes(candidate.name) &&
    candidate.runtimeIdentity === runtimeIdentity && qualifiedStages.every((stage) => candidate[stage] === true) &&
    candidate.profile?.width === profile.width && candidate.profile.height === profile.height &&
    candidate.profile.frameRate === profile.frameRate && candidate.profile.codec === profile.codec &&
    profile.pixelFormat === 'yuv420p' && candidate.profile.pixelFormat === profile.pixelFormat)?.name ?? SOFTWARE
}

// These vectors are trials. They are never selected because a device vendor or a wrapper exists.
export function editingEncoderTrialArgs(name) {
  const args = Object.hasOwn(candidates, name) ? candidates[name] : null
  return args ? ['-c:v', name, ...args, '-profile:v', 'high', '-fps_mode', 'passthrough'] : null
}

const retryableFailures = new Set(['encoder_initialization', 'unsupported_profile', 'encoder_session_unavailable',
  'gpu_memory_exhaustion', 'encoder_runtime', 'hardware_decode', 'invalid_encoded_output'])

export function editingSoftwareFallback(attempt, failure, sourceVerified) {
  return names.includes(attempt) && sourceVerified === true && retryableFailures.has(failure) ? SOFTWARE : null
}
