import { Button, LayerCard, LinkButton, Tooltip, cn } from '@cloudflare/kumo'
import { CaretRightIcon, CheckCircleIcon } from '@phosphor-icons/react'
import { useState } from 'react'
import type { SetupStep } from '../../shared/setup'
import { call } from './api'
import { toasts } from './components'

const CIRCLE = 2 * Math.PI * 7

function Ring({ done, total }: { done: number; total: number }) {
  return (
    <svg viewBox="0 0 18 18" className="size-[18px] shrink-0 -rotate-90" aria-hidden>
      <circle cx="9" cy="9" r="7" fill="none" strokeWidth="2.5" className="stroke-kumo-line" />
      <circle cx="9" cy="9" r="7" fill="none" strokeWidth="2.5" strokeLinecap="round" className="stroke-kumo-brand transition-[stroke-dashoffset] duration-500 ease-out" strokeDasharray={CIRCLE} strokeDashoffset={CIRCLE * (1 - done / total)} />
    </svg>
  )
}

/** In the sidebar, where it moves nothing. Gone for everyone once each step is done or skipped. */
export function SetupLink({ steps }: { steps: SetupStep[] }) {
  const left = steps.filter((step) => step.state === 'todo').length
  if (!left) return null
  const done = steps.length - left
  const text = `Finish setup, ${done} of ${steps.length} done`
  return (
    <div className="shrink-0 px-3.5 pb-3 group-data-[state=collapsed]/sidebar:px-2">
    <Tooltip
      content={text}
      render={
        <a href="#/setup" aria-label={text} className="flex h-9 min-w-0 items-center gap-2.5 rounded-lg px-2 text-sm outline-none ring-1 ring-inset ring-kumo-line transition-colors hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand group-data-[state=collapsed]/sidebar:px-0 group-data-[state=collapsed]/sidebar:justify-center group-data-[state=collapsed]/sidebar:ring-0">
          <Ring done={done} total={steps.length} />
          <span className="truncate font-medium group-data-[state=collapsed]/sidebar:hidden">Finish setup</span>
          <span className="ml-auto shrink-0 text-xs tabular-nums text-kumo-subtle group-data-[state=collapsed]/sidebar:hidden">
            {done} of {steps.length}
          </span>
        </a>
      }
    />
    </div>
  )
}

export function SetupSteps({ steps, onChanged }: { steps: SetupStep[]; onChanged: () => void }) {
  const [pending, setPending] = useState('')
  const todo = steps.filter((step) => step.state === 'todo')
  const skipped = steps.filter((step) => step.state === 'skipped')
  if (!todo.length && !skipped.length) return null
  const skip = async (step: SetupStep, on: boolean) => {
    setPending(step.id)
    try {
      await call('POST', `/setup-steps/${step.id}`, { skip: on })
      onChanged()
    } catch (error) {
      toasts.add({ title: (error as Error).message, variant: 'error' })
    } finally {
      setPending('')
    }
  }
  return (
    <LayerCard className="overflow-hidden p-0 text-sm">
      {todo.length > 0 ? (
        <>
          <div className="flex items-baseline gap-2 border-b border-kumo-hairline px-4 py-3">
            <h2 className="font-semibold">Finish setup</h2>
            <span className="text-xs text-kumo-subtle">
              {steps.length - todo.length} of {steps.length} done. Steps tick themselves off.
            </span>
          </div>
          <ol className="divide-y divide-kumo-hairline">
            {todo.map((step, index) => (
              <li key={step.id} className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3.5 sm:flex-nowrap">
                <span className={cn('mt-0.5 grid size-5 shrink-0 place-items-center rounded-full text-xs font-medium tabular-nums', index ? 'bg-kumo-tint text-kumo-subtle' : 'bg-kumo-brand text-white')}>{index + 1}</span>
                <div className="min-w-0 flex-1 basis-[calc(100%-2.5rem)] sm:basis-0">
                  <h3 className="font-medium">{step.title}</h3>
                  <p className="mt-0.5 max-w-prose text-kumo-subtle">{step.why}</p>
                  {step.how && <p className="mt-0.5 max-w-prose [overflow-wrap:anywhere]">{step.how}</p>}
                </div>
                <div className="flex shrink-0 gap-1 pl-8 sm:pl-0">
                  <Button size="sm" variant="ghost" loading={pending === step.id} onClick={() => skip(step, true)}>
                    Skip
                  </Button>
                  {step.href && (
                    <LinkButton size="sm" variant={index ? 'secondary' : 'primary'} href={step.href}>
                      {step.label ?? 'Open'}
                    </LinkButton>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className="flex items-center gap-2 px-4 py-3">
          <CheckCircleIcon size={18} weight="fill" className="text-kumo-success" /> Setup is finished.
        </p>
      )}
      {skipped.length > 0 && (
        <details className="group border-t border-kumo-hairline">
          <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 px-4 text-kumo-subtle hover:bg-kumo-tint/60 [&::-webkit-details-marker]:hidden">
            <CaretRightIcon className="transition-transform group-open:rotate-90" aria-hidden /> {skipped.length} skipped
          </summary>
          <ul className="divide-y divide-kumo-hairline border-t border-kumo-hairline">
            {skipped.map((step) => (
              <li key={step.id} className="flex items-center justify-between gap-3 px-4 py-2">
                <span className="text-kumo-subtle">{step.title}</span>
                <Button size="sm" variant="ghost" loading={pending === step.id} onClick={() => skip(step, false)}>
                  Bring back
                </Button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </LayerCard>
  )
}
