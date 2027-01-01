import { rename, writeFile } from 'node:fs/promises'

const writing = new Map<string, Promise<void>>()

/** Replaces a file whole. Saves of one file run in call order, so jobs side by side cannot interleave or leave a cut-off file. */
export function saveFile(path: string, data: string): Promise<void> {
  const next = (writing.get(path) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await writeFile(`${path}.tmp`, data)
    await rename(`${path}.tmp`, path)
  })
  writing.set(path, next)
  const clear = () => { if (writing.get(path) === next) writing.delete(path) }
  next.then(clear, clear)
  return next
}
