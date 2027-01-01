export type Mode = 'light' | 'dark'

const KEY = 'camberdock-mode'
const system = matchMedia('(prefers-color-scheme: dark)')
const listeners = new Set<() => void>()

export function chosen(): Mode | null {
  try {
    const value = localStorage.getItem(KEY)
    return value === 'light' || value === 'dark' ? value : null
  } catch {
    return null
  }
}

export const current = (): Mode => chosen() ?? (system.matches ? 'dark' : 'light')

/** Colours the phone's bars like a page that fills the screen with its own colour. Returns the way back. */
export function paintBars(colour: string) {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = colour
  document.body.style.backgroundColor = colour
  return () => {
    document.body.style.backgroundColor = ''
    apply()
  }
}

function apply() {
  const mode = current()
  document.documentElement.dataset.mode = mode
  // The phone's status bar matches the page, not the system, once a mode is picked.
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.content = mode === 'dark' ? '#0b1d22' : '#f7faf9'
    meta.removeAttribute('media')
  }
  for (const listener of listeners) listener()
}

export function choose(mode: Mode | null) {
  try {
    if (mode) localStorage.setItem(KEY, mode)
    else localStorage.removeItem(KEY)
  } catch {}
  apply()
}

export function onModeChange(listener: () => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

system.addEventListener('change', () => chosen() || apply())
apply()
