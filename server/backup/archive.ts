import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { crc32, createInflateRaw } from 'node:zlib'

export type ArchiveReport = {
  ok: boolean
  bytes: number
  entries: number
  // Documents per table, keyed by the table's folder in the export (components keep their path).
  tables: Record<string, number>
  storageFiles: number
  problems: string[]
}

type Entry = { name: string; method: number; flags: number; crc: number; compressed: number; size: number; localOffset: number }

export async function sha256File(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

export async function sha256Stream(stream: AsyncIterable<Uint8Array>) {
  const hash = createHash('sha256')
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

async function readAt(handle: Awaited<ReturnType<typeof open>>, position: number, length: number) {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  return buffer.subarray(0, bytesRead)
}

const u64 = (buffer: Buffer, at: number) => Number(buffer.readBigUInt64LE(at))

async function centralDirectory(path: string, fileSize: number): Promise<Entry[]> {
  const handle = await open(path, 'r')
  try {
    const tailLength = Math.min(fileSize, 65_557)
    const tail = await readAt(handle, fileSize - tailLength, tailLength)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--)
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    if (eocd < 0) throw new Error('not a zip file (no end of central directory)')
    let count = tail.readUInt16LE(eocd + 10)
    let cdSize = tail.readUInt32LE(eocd + 12)
    let cdOffset = tail.readUInt32LE(eocd + 16)
    // Exports with file storage pass 4 GB quickly, and those are written as zip64.
    if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50) {
      const record = await readAt(handle, u64(tail, eocd - 20 + 8), 56)
      if (record.readUInt32LE(0) !== 0x06064b50) throw new Error('broken zip64 directory record')
      count = u64(record, 32)
      cdSize = u64(record, 40)
      cdOffset = u64(record, 48)
    }
    if (cdOffset + cdSize > fileSize) throw new Error('the file is cut short (central directory past the end)')
    const cd = await readAt(handle, cdOffset, cdSize)
    const entries: Entry[] = []
    let at = 0
    for (let i = 0; i < count; i++) {
      if (at + 46 > cd.length || cd.readUInt32LE(at) !== 0x02014b50) throw new Error(`central directory entry ${i + 1} is damaged`)
      const nameLength = cd.readUInt16LE(at + 28)
      const extraLength = cd.readUInt16LE(at + 30)
      const commentLength = cd.readUInt16LE(at + 32)
      const entry: Entry = {
        name: cd.subarray(at + 46, at + 46 + nameLength).toString('utf8'),
        flags: cd.readUInt16LE(at + 8),
        method: cd.readUInt16LE(at + 10),
        crc: cd.readUInt32LE(at + 16),
        compressed: cd.readUInt32LE(at + 20),
        size: cd.readUInt32LE(at + 24),
        localOffset: cd.readUInt32LE(at + 42),
      }
      let extra = at + 46 + nameLength
      const extraEnd = extra + extraLength
      while (extra + 4 <= extraEnd) {
        const id = cd.readUInt16LE(extra)
        const length = cd.readUInt16LE(extra + 2)
        if (id === 0x0001) {
          let field = extra + 4
          if (entry.size === 0xffffffff) (entry.size = u64(cd, field)), (field += 8)
          if (entry.compressed === 0xffffffff) (entry.compressed = u64(cd, field)), (field += 8)
          if (entry.localOffset === 0xffffffff) entry.localOffset = u64(cd, field)
        }
        extra += 4 + length
      }
      entries.push(entry)
      at = extraEnd + commentLength
    }
    for (const entry of entries) {
      const local = await readAt(handle, entry.localOffset, 30)
      if (local.length < 30 || local.readUInt32LE(0) !== 0x04034b50) throw new Error(`${entry.name}: local header missing`)
      entry.localOffset += 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
      if (entry.localOffset + entry.compressed > fileSize) throw new Error(`${entry.name}: data runs past the end of the file`)
    }
    return entries
  } finally {
    await handle.close()
  }
}

// Reads every entry back, checks its CRC and size, and parses every JSONL line, without extracting anything to disk.
async function checkEntry(path: string, entry: Entry, onLine: (line: string) => void) {
  if (entry.flags & 1) throw new Error(`${entry.name}: encrypted`)
  if (entry.method !== 0 && entry.method !== 8) throw new Error(`${entry.name}: unsupported compression ${entry.method}`)
  if (entry.compressed === 0 && entry.size === 0) return
  const raw = createReadStream(path, { start: entry.localOffset, end: entry.localOffset + entry.compressed - 1 })
  const stream = entry.method === 8 ? raw.pipe(createInflateRaw()) : raw
  const jsonl = entry.name.endsWith('.jsonl')
  const decoder = new TextDecoder()
  let crc = 0
  let size = 0
  let pending = ''
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      crc = crc32(chunk, crc)
      size += chunk.length
      if (!jsonl) continue
      pending += decoder.decode(chunk, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop()!
      for (const line of lines) if (line.trim()) onLine(line)
    }
  } catch (error) {
    raw.destroy()
    if (stream !== raw) stream.destroy()
    const message = (error as Error).message
    throw message.startsWith(`${entry.name}:`) ? error : new Error(`${entry.name}: ${message}`)
  }
  if (jsonl && (pending += decoder.decode()).trim()) onLine(pending)
  if (size !== entry.size) throw new Error(`${entry.name}: ${size} bytes instead of ${entry.size}`)
  if (crc !== entry.crc) throw new Error(`${entry.name}: checksum mismatch`)
}

export async function inspectArchive(path: string): Promise<ArchiveReport> {
  const report: ArchiveReport = { ok: false, bytes: 0, entries: 0, tables: {}, storageFiles: 0, problems: [] }
  try {
    report.bytes = (await stat(path)).size
    const entries = await centralDirectory(path, report.bytes)
    report.entries = entries.length
    if (!entries.length) throw new Error('the archive is empty')
    for (const entry of entries) {
      if (entry.name.includes('..') || entry.name.startsWith('/')) throw new Error(`${entry.name}: unsafe path`)
      const table = entry.name.endsWith('/documents.jsonl') ? entry.name.slice(0, -'/documents.jsonl'.length) : null
      if (table !== null) report.tables[table] = 0
      if (/(^|\/)_storage\/[^/]+$/.test(entry.name) && !entry.name.endsWith('.jsonl')) report.storageFiles++
      let lineNo = 0
      await checkEntry(path, entry, (line) => {
        lineNo++
        try {
          JSON.parse(line)
        } catch {
          throw new Error(`${entry.name}: line ${lineNo} is not valid JSON`)
        }
        if (table !== null) report.tables[table]++
      })
    }
    report.ok = true
  } catch (error) {
    report.problems.push((error as Error).message)
  }
  return report
}

// Tables a person wrote to. Convex's own tables (named with a leading underscore) can differ between exports of the same data.
export function userTables(tables: Record<string, number>) {
  return Object.fromEntries(Object.entries(tables).filter(([name]) => !name.split('/').pop()!.startsWith('_')).sort(([a], [b]) => a.localeCompare(b)))
}

export function compareTables(expected: Record<string, number>, actual: Record<string, number>) {
  const want = userTables(expected)
  const got = userTables(actual)
  const differences: string[] = []
  for (const name of new Set([...Object.keys(want), ...Object.keys(got)]))
    if (want[name] !== got[name]) differences.push(`${name}: expected ${want[name] ?? 'no table'}, found ${got[name] ?? 'no table'}`)
  return differences
}
