import { useSyncExternalStore } from 'react'
import { Button, Input, LayerCard } from '@cloudflare/kumo'
import type { Instance } from './api'
import { clientEnv, publicConfig, safeLink, type Preferences } from './operator'
import { toasts } from './components'

const ORGANIZER_ITEM = 'camberdock-organizer-v1'
const empty: Preferences = { tags: [], favorite: false }
let snapshot = new Map<string, Preferences>()
function reload() {
  const next = new Map<string, Preferences>()
  try {
    const stored: Record<string, Preferences> = JSON.parse(localStorage.getItem(ORGANIZER_ITEM) ?? '{}')
    for (const [id, value] of Object.entries(stored)) {
      if (value && Array.isArray(value.tags) && value.tags.every(tag => typeof tag === 'string')) next.set(id, value)
    }
  } catch { /* Storage can be disabled. */ }
  snapshot = next
}
reload()
const listeners = new Set<() => void>()
function changed() {
  reload()
  for (const listener of listeners) listener()
}
window.addEventListener('storage', event => { if (!event.key || event.key === ORGANIZER_ITEM) changed() })
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function useLabels() {
  return useSyncExternalStore(subscribe, () => snapshot)
}

export function exportConfig(instance: Instance) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(publicConfig(instance), null, 2)], {type:'application/json'}))
  link.download = 'camberdock-' + instance.uuid + '.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export async function copyClient(instance: Instance, target: 'next'|'expo'|'vite') {
  try {
    await navigator.clipboard.writeText(clientEnv(instance, target))
    toasts.add({ title: 'Copied', description: 'Paste it into your app\'s env file.' })
  } catch (e) { toasts.add({title:'Could not copy', description:String(e), variant:'error'}) }
}

export function savePreferences(uuid: string, next: Preferences) {
  try {
    const all = JSON.parse(localStorage.getItem(ORGANIZER_ITEM) ?? '{}')
    localStorage.setItem(ORGANIZER_ITEM, JSON.stringify({ ...all, [uuid]: next }))
    changed()
    return true
  } catch {
    toasts.add({ title: 'This browser will not save it', variant: 'error' })
    return false
  }
}

export const toggleFavorite = (uuid: string) => savePreferences(uuid, { ...(snapshot.get(uuid) ?? empty), favorite: !(snapshot.get(uuid) ?? empty).favorite })

// Tags and quick links of one instance, plus the form to edit them. Favorite, export and the client
// variable live in the instance menu, so this shows nothing until there is something to show.
export function InstanceLabels({ instance, editing, onDone }: { instance: Instance; editing: boolean; onDone: () => void }) {
  const prefs = useLabels().get(instance.uuid) ?? empty
  const links = [['Coolify', safeLink(prefs.coolify)], ['Cloudflare DNS', safeLink(prefs.dns)], ['GitHub', instance.code && safeLink('https://github.com/' + instance.code.repo)]].filter(([, url]) => url) as [string, string][]
  if (!editing && !prefs.tags.length && !links.length) return null
  return (
    <div className="grid gap-3">
      {(prefs.tags.length > 0 || links.length > 0) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
          {prefs.tags.map((tag) => (
            <span key={tag} className="rounded bg-kumo-recessed px-2 py-0.5 text-xs">
              {tag}
            </span>
          ))}
          {links.map(([label, url]) => (
            <a className="text-kumo-subtle underline hover:text-kumo-default" key={label} href={url} target="_blank" rel="noreferrer">
              {label}
            </a>
          ))}
        </div>
      )}
      {editing && (
        <LayerCard className="p-4">
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              const data = new FormData(event.currentTarget)
              const tags = [...new Set(String(data.get('tags')).split(',').map((tag) => tag.trim()).filter(Boolean))]
              const coolify = String(data.get('coolify')).trim()
              const dns = String(data.get('dns')).trim()
              if ((coolify && !safeLink(coolify)) || (dns && !safeLink(dns))) return toasts.add({ title: 'Links must be plain https addresses', variant: 'error' })
              if (savePreferences(instance.uuid, { ...prefs, tags, coolify, dns })) onDone()
            }}
          >
            <Input label="Tags, comma separated" name="tags" defaultValue={prefs.tags.join(', ')} maxLength={180} />
            <Input label="Coolify link" name="coolify" defaultValue={prefs.coolify} />
            <Input label="Cloudflare DNS link" name="dns" defaultValue={prefs.dns} />
            <div className="flex items-center gap-2">
              <Button type="submit" variant="primary">
                Save
              </Button>
              <Button type="button" variant="ghost" onClick={onDone}>
                Cancel
              </Button>
              <span className="text-xs text-kumo-subtle">Kept in this browser only.</span>
            </div>
          </form>
        </LayerCard>
      )}
    </div>
  )
}
