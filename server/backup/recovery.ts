import { randomBytes } from 'node:crypto'
import { readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { RecoveryPlan } from '../../shared/contracts'
import { saveFile } from '../services/save'

// Off-site recovery happens in two steps: a plan downloads and checks the backup, and only an
// explicit approval of that exact plan, within its time limit, replaces any data.
export class RecoveryPlans {
  private plans: RecoveryPlan[] = []
  constructor(private dir: string) {}

  private get file() {
    return join(this.dir, 'recovery-plans.json')
  }

  archive(plan: Pick<RecoveryPlan, 'id'>) {
    return join(this.dir, 'recovery', `${plan.id}.zip`)
  }

  async load() {
    this.plans = JSON.parse(await readFile(this.file, 'utf8').catch(() => '[]'))
    // A plan cut off by a panel restart cannot be trusted to have finished its checks or its restore.
    for (const plan of this.plans)
      if (plan.status === 'preparing' || plan.status === 'running') {
        plan.problem = `Interrupted by a panel restart while ${plan.status === 'running' ? 'restoring. Check the instance' : 'preparing'}.`
        plan.status = 'failed'
      }
    // Only a plan that can still be approved needs its download. Twelve characters is a plan id.
    const needed = new Set(this.list().filter((plan) => plan.status === 'ready').map((plan) => `${plan.id}.zip`))
    for (const name of await readdir(join(this.dir, 'recovery')).catch(() => [] as string[]))
      if (/^[\w-]{12}\.zip$/.test(name) && !needed.has(name)) await unlink(join(this.dir, 'recovery', name)).catch(() => {})
    await this.save()
  }

  save() {
    return saveFile(this.file, JSON.stringify(this.plans, null, 2))
  }

  list(now = Date.now()) {
    for (const plan of this.plans)
      if (plan.status === 'ready' && plan.expiresAt <= now) {
        plan.status = 'expired'
        void this.discard(plan)
      }
    return [...this.plans].sort((a, b) => b.createdAt - a.createdAt)
  }

  get(id: string) {
    return this.list().find((plan) => plan.id === id) ?? null
  }

  async create(input: Pick<RecoveryPlan, 'source' | 'sourceInstance' | 'name' | 'target' | 'targetName' | 'by'>, minutes: number, now = Date.now()) {
    const plan: RecoveryPlan = {
      ...input,
      id: randomBytes(9).toString('base64url'),
      createdAt: now,
      expiresAt: now + minutes * 60_000,
      status: 'preparing',
      checksum: null,
      sha256: null,
      bytes: 0,
      tables: {},
      storageFiles: 0,
      problem: null,
      approvedBy: null,
    }
    this.plans.unshift(plan)
    // Finished plans are history; twenty are plenty.
    for (const old of this.plans.splice(20)) await this.discard(old)
    await this.save()
    return plan
  }

  async update(id: string, change: Partial<RecoveryPlan>) {
    const plan = this.plans.find((entry) => entry.id === id)
    if (!plan) throw new Error('No such recovery plan')
    Object.assign(plan, change)
    await this.save()
    return plan
  }

  async discard(plan: RecoveryPlan) {
    await unlink(this.archive(plan)).catch(() => {})
  }
}

export type Approval = { confirm?: unknown; approve?: unknown; acceptMissingChecksum?: unknown }

// Every reason an approval is refused. The plan must be ready, unexpired, checked, and named back exactly.
export function approvalProblem(plan: RecoveryPlan | null, body: Approval, now = Date.now()): string | null {
  if (!plan) return 'No such recovery plan'
  if (plan.status === 'ready' && plan.expiresAt <= now) return 'This plan has expired. Prepare it again so the backup is checked again.'
  if (plan.status !== 'ready') return `This plan is ${plan.status}, not ready for approval`
  if (plan.checksum === 'mismatch') return 'The downloaded backup does not match its recorded checksum'
  if (plan.checksum === 'missing' && body.acceptMissingChecksum !== true) return 'This backup has no recorded checksum. Accept that explicitly to go on.'
  if (body.approve !== true) return 'Approve the recovery explicitly'
  if (body.confirm !== plan.targetName) return 'Type the target instance name to confirm'
  return null
}
