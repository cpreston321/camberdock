// Wait for active workers even on error so the next round cannot overlap them.
export async function eachLimit<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid worker limit')
  let cursor = 0
  async function worker() {
    while (cursor < items.length) await run(items[cursor++])
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker))
  for (const result of results) if (result.status === 'rejected') throw result.reason
}

export function singleFlight<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined
  return () => pending ??= load().finally(() => { pending = undefined })
}
