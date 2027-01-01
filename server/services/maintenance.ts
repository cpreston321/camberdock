import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import type { MaintenanceWindow } from '../../shared/automation'
import { saveFile } from './save'

let windows: MaintenanceWindow[] = []
let file: string | null = null

const DAY = 1440

function localClock(at: number, timeZone: string): { day: number; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(at))
      .map((part) => [part.type, part.value]),
  )
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday)
  return { day, minute: Number(parts.hour) * 60 + Number(parts.minute) }
}

export function covers(window: MaintenanceWindow, at: number): boolean {
  if (window.kind === 'once') return at >= window.start && at < window.end
  const { day, minute } = localClock(at, window.timeZone)
  const end = window.startMinute + window.durationMinutes
  // A window may run past midnight into the next day; durations are capped at a day.
  return window.days.some((start) => (day === start && minute >= window.startMinute && minute < end) || (day === (start + 1) % 7 && minute < end - DAY))
}

export const inMaintenance = (uuid: string, at = Date.now()): boolean => windows.some((window) => window.uuid === uuid && covers(window, at))
export const activeWindow = (uuid: string, at = Date.now()) => windows.find((window) => window.uuid === uuid && covers(window, at)) ?? null
export const listWindows = () => windows.slice()

export function validTimeZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

export function parseWindow(body: any, uuid: string, now = Date.now()): MaintenanceWindow {
  const fail = (message: string) => {
    throw Object.assign(new Error(message), { status: 400 })
  }
  const label = String(body?.label ?? '').trim().slice(0, 80) || 'Maintenance'
  const id = randomBytes(6).toString('hex')
  if (body?.kind === 'once') {
    const start = body.start === 'now' ? now : Number(body.start)
    const end = body.hours !== undefined ? start + Number(body.hours) * 3_600_000 : Number(body.end)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) fail('A window ends after it starts')
    if (end <= now) fail('That window is already over')
    if (end - start > 30 * 86_400_000) fail('A one-off window lasts at most 30 days')
    return { id, uuid, label, kind: 'once', start, end }
  }
  if (body?.kind === 'weekly') {
    const days = Array.isArray(body.days) ? [...new Set<number>(body.days.map(Number))].filter((day) => Number.isInteger(day) && day >= 0 && day <= 6).sort() : []
    const startMinute = Number(body.startMinute)
    const durationMinutes = Number(body.durationMinutes)
    const timeZone = String(body.timeZone ?? 'UTC')
    if (!days.length) fail('Pick at least one day')
    if (!Number.isInteger(startMinute) || startMinute < 0 || startMinute >= DAY) fail('The start time is between 00:00 and 23:59')
    if (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > DAY) fail('A weekly window lasts from 5 minutes to 24 hours')
    if (!validTimeZone(timeZone)) fail('Unknown time zone')
    return { id, uuid, label, kind: 'weekly', days, startMinute, durationMinutes, timeZone }
  }
  return fail('A window is once or weekly')
}

const persist = () => (file ? saveFile(file, JSON.stringify(windows, null, 2)) : Promise.resolve())

export async function loadMaintenance(path: string) {
  file = path
  windows = JSON.parse(await readFile(path, 'utf8').catch((error) => { if (error.code === 'ENOENT') return '[]'; throw error }))
}

export async function addWindow(window: MaintenanceWindow) {
  windows.push(window)
  await persist()
  return window
}

export async function transferWindows(from: string, to: string) {
  for (const window of windows) if (window.uuid === from) window.uuid = to
  await persist()
}

export async function removeWindow(id: string) {
  const before = windows.length
  windows = windows.filter((window) => window.id !== id)
  if (windows.length !== before) await persist()
  return windows.length !== before
}

// One-off windows that ended a day ago, and windows of deleted instances, go away.
export async function pruneWindows(known: (uuid: string) => boolean, now = Date.now()) {
  const kept = windows.filter((window) => known(window.uuid) && !(window.kind === 'once' && window.end < now - 86_400_000))
  if (kept.length === windows.length) return
  windows = kept
  await persist()
}

export function resetMaintenance(next: MaintenanceWindow[] = []) {
  windows = next
  file = null
}
