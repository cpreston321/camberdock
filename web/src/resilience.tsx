import { Button, LayerCard, Text } from '@cloudflare/kumo'
import { Component, type ComponentType, lazy, type ReactNode } from 'react'
import { call } from './api'

const RELOADED = 'camberdock-code-reload'
let reported = 0

export function reportError(error: unknown, detail = '') {
  if (reported++ >= 5) return
  const problem = error instanceof Error ? error : new Error(String(error))
  call('POST', '/client-error', { message: problem.message, stack: `${problem.stack ?? ''}\n${detail}`.slice(0, 3000), page: location.hash, agent: navigator.userAgent }).catch(() => {})
}

// A page's code can fail to download while the panel restarts, or after a new version replaced the
// files this tab knows about. Browsers remember the failure, so the reliable way out is one reload.
export function lazyPage<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  return lazy(async () => {
    try {
      return await load()
    } catch (first) {
      await new Promise((resolve) => setTimeout(resolve, 700))
      try {
        return await load()
      } catch {
        if (Date.now() - Number(sessionStorage.getItem(RELOADED) ?? 0) > 60_000) {
          sessionStorage.setItem(RELOADED, String(Date.now()))
          location.reload()
          return new Promise<never>(() => {})
        }
        throw first
      }
    }
  })
}

type Props = { children: ReactNode; resetKey?: string; fill?: boolean }

export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    reportError(error, info.componentStack ?? '')
  }

  componentDidUpdate(previous: Props) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  render() {
    if (!this.state.error) return this.props.children
    const card = (
      <LayerCard className="grid w-full max-w-md gap-3 p-6">
        <Text variant="heading3" as="h2">
          This page could not be shown
        </Text>
        <Text variant="secondary" size="sm">
          {this.state.error.message || 'Something in the page failed.'} The details were sent to the panel's log.
        </Text>
        <div>
          <Button variant="primary" onClick={() => location.reload()}>
            Reload
          </Button>
        </div>
      </LayerCard>
    )
    return this.props.fill ? <div className="grid min-h-screen place-items-center px-4">{card}</div> : card
  }
}
