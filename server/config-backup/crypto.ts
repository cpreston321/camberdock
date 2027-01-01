import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

// File layout: MAGIC | u32 header length | header JSON | AES-256-GCM ciphertext | 16-byte tag.
// The header is authenticated as additional data, so changing the KDF settings or the IV breaks decryption.
const MAGIC = Buffer.from('SBCFG\x01', 'latin1')
const TAG_BYTES = 16
export const MIN_KEY_LENGTH = 20
const DEFAULT_N = 2 ** 15
const MIN_N = 2 ** 14
const MAX_N = 2 ** 20

// Files from before the rename from Stackberth carry the second name and stay readable.
export const CONFIG_FORMATS = ['camberdock-config', 'stackberth-config'] as const
export type ConfigFormat = (typeof CONFIG_FORMATS)[number]

export type SealedHeader = {
  format: ConfigFormat
  version: 1
  createdAt: number
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  cipher: 'aes-256-gcm'
  iv: string
  // Tells a wrong key apart from a damaged file without revealing anything about the key.
  check: string
}

export class ConfigCryptoError extends Error {
  constructor(message: string, readonly reason: 'format' | 'key' | 'damaged') {
    super(message)
  }
}

export function keyProblem(key: string | undefined): string | null {
  if (!key) return 'Set CONFIG_BACKUP_KEY to the passphrase for configuration backups'
  if (key.length < MIN_KEY_LENGTH) return `CONFIG_BACKUP_KEY must be at least ${MIN_KEY_LENGTH} characters`
  return null
}

function derive(passphrase: string, kdf: SealedHeader['kdf']) {
  return scryptSync(passphrase.normalize('NFC'), Buffer.from(kdf.salt, 'base64'), 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r + 1024 * 1024 })
}

const checkOf = (key: Buffer, format: ConfigFormat) => createHmac('sha256', key).update(`${format}-key-check`).digest().subarray(0, 8).toString('base64')

export function seal(plaintext: Uint8Array, passphrase: string, createdAt = Date.now(), N = DEFAULT_N): Uint8Array {
  const problem = keyProblem(passphrase)
  if (problem) throw new ConfigCryptoError(problem, 'key')
  const kdf = { name: 'scrypt' as const, N, r: 8, p: 1, salt: randomBytes(16).toString('base64') }
  const key = derive(passphrase, kdf)
  const iv = randomBytes(12)
  const header: SealedHeader = { format: 'camberdock-config', version: 1, createdAt, kdf, cipher: 'aes-256-gcm', iv: iv.toString('base64'), check: checkOf(key, 'camberdock-config') }
  const headerBytes = Buffer.from(JSON.stringify(header))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(headerBytes.length)
  const aad = Buffer.concat([MAGIC, length, headerBytes])
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const body = Buffer.concat([cipher.update(gzipSync(plaintext)), cipher.final()])
  return Buffer.concat([aad, body, cipher.getAuthTag()])
}

export function readHeader(sealed: Uint8Array): { header: SealedHeader; aad: Buffer; body: Buffer } {
  const bytes = Buffer.from(sealed)
  if (bytes.length < MAGIC.length + 4 || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new ConfigCryptoError('This is not a Camberdock configuration backup', 'format')
  const length = bytes.readUInt32BE(MAGIC.length)
  const start = MAGIC.length + 4
  if (length > 4096 || start + length + TAG_BYTES > bytes.length) throw new ConfigCryptoError('The backup is cut off or damaged', 'damaged')
  let header: SealedHeader
  try {
    header = JSON.parse(bytes.subarray(start, start + length).toString('utf8'))
  } catch {
    throw new ConfigCryptoError('The backup header is damaged', 'damaged')
  }
  const { kdf } = header ?? ({} as SealedHeader)
  if (!CONFIG_FORMATS.includes(header?.format) || header.version !== 1 || header.cipher !== 'aes-256-gcm' || kdf?.name !== 'scrypt')
    throw new ConfigCryptoError('This backup was made by a newer or unknown version of Camberdock', 'format')
  // Bounds keep a crafted header from making key derivation take minutes or gigabytes.
  if (!(Number.isInteger(kdf.N) && kdf.N >= MIN_N && kdf.N <= MAX_N && (kdf.N & (kdf.N - 1)) === 0 && kdf.r === 8 && kdf.p === 1))
    throw new ConfigCryptoError('The backup header has key settings Camberdock does not accept', 'damaged')
  return { header, aad: bytes.subarray(0, start + length), body: bytes.subarray(start + length) }
}

export function open(sealed: Uint8Array, passphrase: string): { header: SealedHeader; plaintext: Buffer } {
  const { header, aad, body } = readHeader(sealed)
  const key = derive(passphrase, header.kdf)
  const expected = Buffer.from(header.check, 'base64')
  const actual = Buffer.from(checkOf(key, header.format), 'base64')
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new ConfigCryptoError('Wrong CONFIG_BACKUP_KEY for this backup', 'key')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64'))
  decipher.setAAD(aad)
  decipher.setAuthTag(body.subarray(body.length - TAG_BYTES))
  try {
    const compressed = Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()])
    return { header, plaintext: gunzipSync(compressed) }
  } catch {
    throw new ConfigCryptoError('The backup is damaged: its contents do not match their authentication tag', 'damaged')
  }
}
