import { Select, Text } from '@cloudflare/kumo'
import { useEffect, useState } from 'react'
import { call, type Limits } from './api'

type Candidate = { uuid: string; name: string; fits: boolean; recommended: boolean; reasons: string[]; warnings: string[] }

// Empty means best fit, worked out again when the job runs. Hidden with one server.
export function ServerPicker({ limits, value, onChange, label = 'Server' }: { limits: Limits; value: string; onChange: (uuid: string) => void; label?: string }) {
  const [candidates, setCandidates] = useState<Candidate[] | null>(null)
  const key = JSON.stringify(limits)
  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      call<{ candidates: Candidate[] }>('POST', '/servers/placement', limits).then(
        (result) => live && setCandidates(result.candidates),
        () => {},
      )
    }, 300)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [key])
  if (!candidates || candidates.length < 2) return null
  const best = candidates.find((candidate) => candidate.recommended)
  const chosen = candidates.find((candidate) => candidate.uuid === value)
  const items = {
    '': best ? `Best fit: ${best.name} now` : 'Best fit: none fits now',
    ...Object.fromEntries(candidates.map((candidate) => [candidate.uuid, candidate.fits ? candidate.name : `${candidate.name} (does not fit)`])),
  }
  const notes = chosen ? [...chosen.reasons, ...chosen.warnings] : best ? best.warnings : candidates.flatMap((candidate) => candidate.reasons.map((reason) => `${candidate.name}: ${reason}`))
  return (
    <div className="grid gap-1">
      <Select className="w-full" label={label} hideLabel={false} value={value} onValueChange={(next) => onChange(String(next ?? ''))} items={items} />
      {notes.map((note) => (
        <Text key={note} variant="secondary" size="sm">
          {note}
        </Text>
      ))}
    </div>
  )
}
