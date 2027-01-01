// /api/provisioning and /api/costs. None of these paths is listed in access/roles, so every one needs an owner.
import type { Provisioning } from './service'

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })

export async function provisioningApi(method: string, pathname: string, url: URL, body: any, service: Provisioning): Promise<Response | null> {
  const [, , resource, id, action] = pathname.split('/')
  if (resource === 'provisioning') {
    if (!id && method === 'GET') return json(service.status())
    if (id === 'catalog' && action && method === 'GET') return json(await service.catalog(action, url.searchParams.get('fresh') === '1'))
    if (id === 'plan' && method === 'POST') return json(await service.plan(body))
    if (!id && method === 'POST') {
      const { request, replayed } = await service.order(body)
      return json({ request, replayed }, replayed ? 200 : 202)
    }
    if (id && !action && method === 'GET') {
      const found = service.status().requests.find((entry) => entry.id === id)
      return found ? json(found) : json({ error: 'No such server order' }, 404)
    }
    if (id && method === 'POST' && action === 'retry') return json(await service.retry(id, body), 202)
    if (id && method === 'POST' && action === 'adopt') return json(await service.adopt(id, body), 202)
    if (id && method === 'POST' && action === 'dismiss') return json(await service.dismiss(id))
    return json({ error: 'Not found' }, 404)
  }
  if (resource === 'costs') {
    if (!id && method === 'GET') return json(service.costs())
    if (id === 'settings' && method === 'PATCH') return json({ settings: await service.setCostSettings(body) })
    if (id === 'servers' && action && method === 'PATCH') {
      await service.setServerBill(action, body)
      return json(service.costs())
    }
    return json({ error: 'Not found' }, 404)
  }
  return null
}
