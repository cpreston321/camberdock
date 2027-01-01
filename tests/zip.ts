import { deflateRawSync } from 'node:zlib'
import { crc32 } from 'node:zlib'

// A minimal zip writer for test fixtures shaped like a Convex export. Odd entries are deflated, even ones stored.
export function makeZip(files: Record<string, string | Uint8Array>) {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  Object.entries(files).forEach(([name, content], index) => {
    const data = Buffer.from(content)
    const method = index % 2 ? 8 : 0
    const packed = method === 8 ? deflateRawSync(data) : data
    const nameBytes = Buffer.from(name)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(method, 10)
    entry.writeUInt32LE(crc, 16)
    entry.writeUInt32LE(packed.length, 20)
    entry.writeUInt32LE(data.length, 24)
    entry.writeUInt16LE(nameBytes.length, 28)
    entry.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, packed)
    central.push(entry, nameBytes)
    offset += local.length + nameBytes.length + packed.length
  })
  const cd = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

const jsonl = (rows: object[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n'

export function convexExport(messages = 3, users = 2) {
  return makeZip({
    'README.md': 'Convex export\n',
    '_tables/documents.jsonl': jsonl([{ name: 'messages', id: 1 }, { name: 'users', id: 2 }]),
    'messages/documents.jsonl': jsonl(Array.from({ length: messages }, (_, i) => ({ _id: `m${i}`, body: `hello ${i}` }))),
    'messages/generated_schema.jsonl': jsonl([{ body: 'string' }]),
    'users/documents.jsonl': jsonl(Array.from({ length: users }, (_, i) => ({ _id: `u${i}`, name: `user ${i}` }))),
    '_storage/documents.jsonl': jsonl([{ _id: 's1', sha256: 'abc', size: 5 }]),
    '_storage/s1': 'bytes',
  })
}
