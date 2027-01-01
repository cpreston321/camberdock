import { useEffect, useState } from 'react'
export type Route = { page: 'overview' | 'applications' | 'protection' | 'schedule' | 'monitoring' | 'servers' | 'functions' | 'jobs' | 'activity' | 'storage' | 'setup'; focus?: string } | { page: 'instance'; uuid: string; tab: string }
const PAGES = ['applications', 'protection', 'schedule', 'monitoring', 'servers', 'functions', 'jobs', 'activity', 'storage', 'setup'] as const
function parseRoute(hash: string): Route {
  const [first, uuid, tab] = hash.replace(/^#\/?/, '').split('/')
  if (first === 'i' && uuid) return { page: 'instance', uuid, tab: tab || 'overview' }
  return { page: (PAGES as readonly string[]).includes(first) ? first : 'overview', focus: uuid } as Route
}
export const go = (path: string) => {
  window.location.hash = path
}
export function useRoute() {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash))
  useEffect(() => {
    const onChange = () => {
      setRoute(parseRoute(window.location.hash))
      window.scrollTo({ top: 0 })
    }
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  return route
}
