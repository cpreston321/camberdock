import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import type { BackupKind } from '../../shared/contracts'

// Written next to every backup once it has been read back in full. A backup without one was never checked.
export type Manifest = {
  version: 1
  name: string
  uuid: string
  instance: string
  kind: BackupKind | null
  createdAt: number
  includeFiles: boolean
  sha256: string
  bytes: number
  tables: Record<string, number>
  storageFiles: number
  checkedAt: number
  problem?: string
  offsite?: { sha256: string; verifiedAt: number }
  restoreTest?: { at: number; ok: boolean; detail: string }
}

export const manifestPath = (zip: string) => `${zip}.json`

export async function readManifest(zip: string): Promise<Manifest | null> {
  try {
    const parsed = JSON.parse(await readFile(manifestPath(zip), 'utf8'))
    return parsed?.version === 1 && typeof parsed.sha256 === 'string' ? parsed : null
  } catch {
    return null
  }
}

export async function writeManifest(zip: string, manifest: Manifest) {
  const path = manifestPath(zip)
  await writeFile(`${path}.tmp`, JSON.stringify(manifest, null, 2))
  await rename(`${path}.tmp`, path)
}

export async function removeBackup(zip: string) {
  await Promise.all([unlink(zip).catch(() => {}), unlink(manifestPath(zip)).catch(() => {})])
}
