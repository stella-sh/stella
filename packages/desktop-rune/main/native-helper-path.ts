import { existsSync } from 'node:fs'
import path from 'node:path'
import { NATIVE_OUT_DIR } from './app-paths.js'

const platformDir = process.platform === 'win32'
  ? 'win32'
  : process.platform === 'darwin'
    ? 'darwin'
    : process.platform

const resolvedHelperPaths = new Map<string, string>()

const NEGATIVE_CACHE_TTL_MS = 30_000
const missingHelperUntil = new Map<string, number>()

export const nativeHelperDirectories = (): string[] => [path.join(NATIVE_OUT_DIR, platformDir)]

export const resolveNativeHelperPath = (baseName: string): string | null => {
  const cached = resolvedHelperPaths.get(baseName)
  if (cached !== undefined) {
    return cached
  }

  const missingUntil = missingHelperUntil.get(baseName)
  if (missingUntil !== undefined && performance.now() < missingUntil) {
    return null
  }

  const ext = process.platform === 'win32' ? '.exe' : ''
  const fileName = `${baseName}${ext}`
  const candidates = nativeHelperDirectories().map((directory) => path.join(directory, fileName))
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      missingHelperUntil.delete(baseName)
      resolvedHelperPaths.set(baseName, candidate)
      return candidate
    }
  }

  missingHelperUntil.set(baseName, performance.now() + NEGATIVE_CACHE_TTL_MS)
  return null
}
