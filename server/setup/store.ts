import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { SETUP_KEYS, type Env } from './validate'

// Settings saved by the first-run wizard live in the data volume, readable by the panel's user only.
// Variables set in the deployment always win, so an install configured through its environment is unchanged.
export const setupFile = (dataDir: string) => join(resolve(dataDir), 'setup.env')

const ALLOWED: ReadonlySet<string> = new Set(SETUP_KEYS)

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/)
    if (!match || !ALLOWED.has(match[1])) continue
    const raw = match[2]
    out[match[1]] = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? JSON.parse(raw) : raw
  }
  return out
}

export function serializeEnvFile(values: Record<string, string>): string {
  const lines = ['# Written by the Camberdock setup wizard. Variables set in the environment take precedence.']
  for (const key of SETUP_KEYS) {
    const value = values[key]
    if (value === undefined || value === '') continue
    if (/[\r\n\0]/.test(value)) throw new Error(`${key} cannot contain a line break`)
    lines.push(`${key}=${/^[\w.:/@,|+=-]*$/.test(value) ? value : JSON.stringify(value)}`)
  }
  return lines.join('\n') + '\n'
}

export function readSaved(dataDir: string): Record<string, string> {
  const file = setupFile(dataDir)
  return existsSync(file) ? parseEnvFile(readFileSync(file, 'utf8')) : {}
}

export function writeSaved(dataDir: string, values: Record<string, string>) {
  const file = setupFile(dataDir)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, serializeEnvFile(values), { mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, file)
}

// Fills only what the environment leaves unset or empty. Returns the keys it filled.
export function applySaved(env: Env, saved: Record<string, string>): string[] {
  const filled: string[] = []
  for (const [key, value] of Object.entries(saved))
    if (!env[key] && value) {
      env[key] = value
      filled.push(key)
    }
  return filled
}
