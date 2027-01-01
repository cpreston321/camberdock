import type { Channel, ChannelTest } from '../../shared/monitoring'

export type Message = { title: string; lines: string[]; level: 'problem' | 'warning' | 'recovered' | 'info' }

const ICON: Record<Message['level'], string> = { problem: '🔴', warning: '🟠', recovered: '🟢', info: '🔵' }
const DISCORD_LIMIT = 2000

// Each service gets the body shape it renders. The email relay gets plain fields any mail API can map.
export function payload(channel: Channel, message: Message): unknown {
  const text = message.lines.join('\n')
  if (channel.kind === 'slack') return { text: `${ICON[message.level]} *${message.title}*${text ? `\n${text}` : ''}` }
  if (channel.kind === 'discord') {
    const content = `${ICON[message.level]} **${message.title}**${text ? `\n${text}` : ''}`
    return { content: content.length > DISCORD_LIMIT ? content.slice(0, DISCORD_LIMIT - 1) + '…' : content, allowed_mentions: { parse: [] } }
  }
  return {
    to: (channel.to ?? '').split(',').map((address) => address.trim()).filter(Boolean),
    subject: `[Camberdock] ${message.title}`,
    text: `${message.title}\n\n${text}\n`,
    level: message.level,
  }
}

export async function deliver(channel: Channel, message: Message, send: typeof fetch = fetch): Promise<void> {
  const res = await send(channel.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload(channel, message)),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`${channel.name} answered ${res.status}`)
}

export function attempt(channel: Channel, message: Message, send: typeof fetch = fetch, redact: (text: string) => string = (text) => text): Promise<ChannelTest> {
  return deliver(channel, message, send).then(
    (): ChannelTest => ({ id: channel.id, name: channel.name, ok: true }),
    // A failed send can echo the webhook address back, which holds its secret.
    (error: Error): ChannelTest => ({ id: channel.id, name: channel.name, ok: false, error: redact(error?.message ?? String(error)).replaceAll(channel.url, '[webhook]') }),
  )
}

export async function broadcast(channels: Channel[], message: Message, send: typeof fetch = fetch, redact: (text: string) => string = (text) => text): Promise<ChannelTest[]> {
  return Promise.all(channels.filter((channel) => channel.enabled).map((channel) => attempt(channel, message, send, redact)))
}
