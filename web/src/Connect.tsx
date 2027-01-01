import { Button, Checkbox, LayerCard, Tabs } from '@cloudflare/kumo'
import { DownloadSimpleIcon, EyeIcon, EyeSlashIcon } from '@phosphor-icons/react'
import { type ReactNode, useState } from 'react'
import { call, type Instance } from './api'
import { CopyButton, toasts } from './components'

import { clientVariables, envFile, type Framework } from './envFile'

const FRAMEWORK_KEY = 'camberdock-framework'

// Safari only lets a page write to the clipboard inside the tap itself, so a value that still has
// to be fetched is handed over as a promise instead of being awaited first.
async function copyText(text: string | Promise<string>) {
  if (typeof text === 'string') await navigator.clipboard.writeText(text)
  else if (typeof ClipboardItem !== 'undefined') await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((value) => new Blob([value], { type: 'text/plain' })) })])
  else await navigator.clipboard.writeText(await text)
}

function Row({ name, value, shown = true, onCopy, extra }: { name: string; value: string; shown?: boolean; onCopy: () => Promise<unknown>; extra?: ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <div className="truncate font-mono text-xs text-kumo-subtle">{name}</div>
        <div className="truncate font-mono text-sm">{shown ? value : '••••••••••••••••'}</div>
      </div>
      {extra}
      <CopyButton size="sm" shape="square" aria-label={`Copy ${name}`} copy={onCopy} />
    </div>
  )
}

export function ConnectCard({ instance }: { instance: Instance }) {
  return <Connection key={instance.uuid} instance={instance} />
}

function Connection({ instance }: { instance: Instance }) {
  const [includeKey, setIncludeKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [framework, setFramework] = useState<Framework>(() => {
    try {
      const saved = localStorage.getItem(FRAMEWORK_KEY)
      return saved === 'next' || saved === 'expo' ? saved : 'vite'
    } catch {
      return 'vite'
    }
  })
  const [adminKey, setAdminKey] = useState<string | null>(null)
  const [shown, setShown] = useState(false)
  const choose = (value: string) => {
    setFramework(value as Framework)
    try {
      localStorage.setItem(FRAMEWORK_KEY, value)
    } catch {}
  }
  const loadKey = () =>
    adminKey
      ? Promise.resolve(adminKey)
      : call<{ adminKey: string }>('GET', `/instances/${instance.uuid}/admin-key`).then((data) => {
          setAdminKey(data.adminKey)
          return data.adminKey
        })
  const reveal = () => {
    if (shown) return setShown(false)
    loadKey().then(() => setShown(true), (error: Error) => toasts.add({ title: 'Could not read the admin key', description: error.message, variant: 'error' }))
  }

  if (!instance.url)
    return (
      <LayerCard className="p-5">
        <h2 className="text-sm font-semibold">Connect your app</h2>
        <p className="mt-2 text-sm text-kumo-subtle">This instance has no address yet. Set one under Settings, Domains.</p>
      </LayerCard>
    )

  const app = clientVariables(framework, instance.url, instance.siteUrl)
  const everything = () => loadKey().then((key) => envFile(framework, instance.url!, instance.siteUrl, key))
  const download = async () => {
    setSaving(true)
    try {
      const text = includeKey ? await everything() : envFile(framework, instance.url!, instance.siteUrl)
      const link = document.createElement('a')
      link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
      link.download = '.env.local'
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(link.href), 30000)
      setIncludeKey(false)
    } catch (error) {
      toasts.add({ title: 'Download failed', description: (error as Error).message, variant: 'error' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <LayerCard className="grid content-start gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Connect your app</h2>
        <Tabs
          className="w-fit max-w-full"
          variant="segmented"
          value={framework}
          onValueChange={choose}
          tabs={[
            { value: 'vite', label: 'Vite / React' },
            { value: 'next', label: 'Next.js' },
            { value: 'expo', label: 'Expo' },
          ]}
        />
      </div>

      <div className="grid gap-3">
        <div className="text-xs font-medium uppercase tracking-wide text-kumo-subtle">In your app</div>
        {app.map(([name, value]) => (
          <Row key={name} name={name} value={value} onCopy={() => copyText(`${name}=${value}`)} />
        ))}
      </div>

      <div className="grid gap-3 border-t border-kumo-hairline pt-4">
        <div className="text-xs font-medium uppercase tracking-wide text-kumo-subtle">To deploy functions</div>
        <Row name="CONVEX_SELF_HOSTED_URL" value={instance.url} onCopy={() => copyText(`CONVEX_SELF_HOSTED_URL=${instance.url}`)} />
        <Row
          name="CONVEX_SELF_HOSTED_ADMIN_KEY"
          value={adminKey ?? ''}
          shown={shown && Boolean(adminKey)}
          onCopy={() => copyText(loadKey().then((key) => `CONVEX_SELF_HOSTED_ADMIN_KEY=${key}`))}
          extra={<Button size="sm" shape="square" variant="ghost" icon={shown ? <EyeSlashIcon /> : <EyeIcon />} aria-label={shown ? 'Hide the admin key' : 'Show the admin key'} onClick={reveal} />}
        />
        <p className="text-xs text-kumo-subtle">The admin key gives full access to this instance's data. Keep it out of the app and out of git.</p>
      </div>

      <Checkbox label="Include admin key in download (local deployments only)" checked={includeKey} onCheckedChange={(value) => setIncludeKey(value === true)} />
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" icon={<DownloadSimpleIcon />} loading={saving} onClick={download}>
          Download .env.local{includeKey ? ' with key' : ''}
        </Button>
        <CopyButton size="sm" copy={() => copyText(everything())}>
          Copy all for .env.local
        </CopyButton>
        <a href={`#/i/${instance.uuid}/code`} className="text-sm text-kumo-subtle underline hover:text-kumo-default">
          Deploy commands
        </a>
      </div>
    </LayerCard>
  )
}
