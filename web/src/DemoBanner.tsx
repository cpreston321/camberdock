import { Banner } from '@cloudflare/kumo'
import { FlaskIcon } from '@phosphor-icons/react'

export function DemoBanner({ onExit }: { onExit?: () => void }) {
  return (
    <Banner
      className="mb-5"
      size="sm"
      variant="alert"
      icon={<FlaskIcon weight="fill" />}
      title="Demo mode"
      description={
        <span>
          Simulated instances. Nothing you do here reaches Coolify, Cloudflare or any server.{' '}
          {onExit && (
            <button type="button" className="underline" onClick={onExit}>
              Back to setup
            </button>
          )}
        </span>
      }
    />
  )
}
