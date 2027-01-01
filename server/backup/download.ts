import { stat } from 'node:fs/promises'
import { type Download, mbOf } from '../../shared/work'

const LOOK_MS = 2000
const MAKING_MS = 180_000
const STILL_MS = 120_000
const STORAGE_HINT = 'look for storage errors in the log of this instance'

type Options = { file: string; expected?: number; log?: (line: string) => void; show: (download: Download | undefined) => void; now?: () => number }

/** Follows one export through the file the Convex CLI writes. It creates that file only once Convex has finished making the export. */
export function followExport({ file, expected, log, show, now = Date.now }: Options) {
  const started = now()
  let bytes = 0
  let movedAt = started
  let said = false
  let stalled = false
  let ended = false
  const look = async () => {
    const size = await stat(file).then((found) => found.size, () => 0)
    if (ended) return
    const at = now()
    if (!size) {
      if (!said && at - started >= MAKING_MS) {
        said = true
        log?.(`Convex is still making the export. That is normal with a lot of data. If it never ends, ${STORAGE_HINT}.`)
      }
      return
    }
    const download = (): Download => ({ bytes, ...(expected && bytes <= expected * 1.02 ? { expected } : {}), ...(stalled ? { stalled } : {}) })
    if (size > bytes) {
      bytes = size
      movedAt = at
      if (stalled) log?.('The download is moving again.')
      stalled = false
      show(download())
    } else if (!stalled && at - movedAt >= STILL_MS) {
      stalled = true
      log?.(`The download has not moved for ${STILL_MS / 60_000} minutes, at ${mbOf(download())}. Convex keeps trying. If it stays there, ${STORAGE_HINT}.`)
      show(download())
    }
  }
  const timer = setInterval(() => void look(), LOOK_MS)
  return {
    look,
    downloading: () => bytes > 0,
    stop() {
      ended = true
      clearInterval(timer)
      show(undefined)
    },
  }
}
