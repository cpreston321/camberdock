import {test,expect} from 'bun:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {auditLog,describeRequest} from '../server/services/audit'

test('audit keeps allowlisted actions and omits variable names and values', () => {
  expect(describeRequest('/api/instances/svc1/env/PRIVATE')).toEqual({action:'instances/env',target:'svc1'})
  expect(describeRequest('/api/applications/private-name/previews/resume')).toEqual({action:'applications/previews/resume',target:''})
  expect(describeRequest('/api/queue/job-id/cancel')).toEqual({action:'queue/cancel',target:''})
  expect(describeRequest('/api/storage/delete/private-name')).toEqual({action:'storage/delete',target:''})
})
test('audit says what was done on every kind of route that changes something', () => {
  const routes: Record<string, string> = {
    provisioning: 'provisioning/order', 'provisioning/plan': 'provisioning/plan', 'provisioning/p1/retry': 'provisioning/retry', 'provisioning/p1/adopt': 'provisioning/adopt', 'provisioning/p1/dismiss': 'provisioning/dismiss',
    'upkeep/cleanup': 'upkeep/cleanup', 'config-backup': 'config-backup', 'memory/settings': 'memory/settings', 'memory/capacity': 'memory/capacity', 'costs/settings': 'costs/settings', 'costs/servers/s1': 'costs/servers',
    'app-presets/x1': 'app-presets', 'setup-steps/x1': 'setup-steps', 'monitoring/config': 'monitoring/config', 'monitoring/digest': 'monitoring/digest', 'monitoring/run': 'monitoring/run',
    'instances/s1/code/0123456789abcdef': 'instances/code', 'instances/s1/rehearsals': 'instances/rehearsals', 'instances/s1/backups/b.zip/restore': 'instances/backups/restore',
    'applications/a1/environments/e1/sleep': 'applications/environments/sleep', 'applications/a1/environments/e1/wake': 'applications/environments/wake', 'applications/a1/refresh': 'applications/refresh',
    'applications/a1/refresh/sync': 'applications/refresh/sync', 'applications/a1/auto-wake': 'applications/auto-wake', 'applications/plan': 'applications/plan',
    'servers/refresh': 'servers/refresh', 'servers/s1/validate': 'servers/validate', 'migrations/plan': 'migrations/plan', 'migrations/m1/cutover': 'migrations/cutover',
    'schedule/run': 'schedule/run', 'rollout/halt': 'rollout/halt', 'storage/empty-trash': 'storage/empty-trash', 'protection/recovery/r1/approve': 'protection/recovery/approve',
  }
  expect(Object.fromEntries(Object.keys(routes).map(route => [route, describeRequest(`/api/${route}`).action]))).toEqual(routes)
})
test('audit searches newest first across rotation and survives restart', async () => {
  const dir = await mkdtemp(join(tmpdir(),'sb-audit-'))
  try {
    const store = auditLog(dir,1)
    await Promise.all([1,2,3].map(at => store.write({at,actor:'Operator',method:'POST',action:'instances/backup',target:'svc1',status:202})))
    expect((await auditLog(dir).search('operator 202')).map(r=>r.at)).toEqual([3,2])
    expect(await store.search('stop')).toEqual([])
  } finally { await rm(dir,{recursive:true,force:true}) }
})
