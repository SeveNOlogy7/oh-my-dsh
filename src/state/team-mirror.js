import path from 'node:path'
import { omdPath } from '../core/paths.js'
import { readJsonSafe, writeJsonAtomic, createMutex } from '../core/atomic.js'

/**
 * Mirror OMD plan task rows onto the DSH host Agent Teams shared board.
 *
 * Ultrawork plans live as checkbox rows in `.omd/plans/*.md` and nothing else
 * saw them, so the session panel's shared-tasks column stayed empty while the
 * work was real. This module copies each row onto the host board (one board
 * task per row, mapped through `.omd/team-mirror.json`) and keeps completion
 * in sync. Only the ROOT session mirrors: a delegated child working the same
 * workspace would otherwise create a duplicate per row per child.
 *
 * The mapping file records `{ [planKey]: { [taskRowId]: teamTaskId } }` where
 * planKey is the basename of the plan source. Board tasks are never deleted
 * when a row disappears; only the stale mapping entry is pruned, because the
 * board is user-visible shared state and a removed plan row is usually a
 * renumbering, not a request to drop history.
 */

const zeroSummary = (reason) => ({
  created: 0,
  completed: 0,
  reopened: 0,
  skipped: reason ? 1 : 0,
  reason: reason ?? null,
})

/** Serialize every mapping write per process so concurrent calls cannot interleave. */
const withMappingLock = createMutex()

function planKeyOf(plan) {
  // Split on BOTH separators: a plan source recorded on one OS is keyed the
  // same way when the mapping file is read on another, and `path.basename`
  // alone keeps a whole Windows-style path on POSIX.
  const source = String(plan.source ?? 'plan')
  const parts = source.split(/[\\/]/)
  return parts[parts.length - 1] || source
}

async function readMapping(file) {
  const read = await readJsonSafe(file)
  if (!read.ok || typeof read.value !== 'object' || read.value === null || Array.isArray(read.value)) {
    return {}
  }
  return read.value
}

async function writeMapping(file, mapping) {
  await writeJsonAtomic(file, mapping)
}

/**
 * Sync one parsed plan document onto the host Agent Teams shared board.
 * Never throws: every failure path is reported through the summary.
 *
 * @param {{ctx?:object, agent:object, root?:boolean, plan:object|null, workspace:string,
 *          autoEnable?:boolean, ledger?:(event:object)=>any}} input
 * @returns {Promise<{created:number, completed:number, reopened:number, skipped:number, reason:string|null}>}
 */
export async function syncPlanToTeamBoard({ ctx, agent, root, plan, workspace, autoEnable, ledger }) {
  try {
    if (!plan || plan.total === 0) return zeroSummary('no-plan')
    if (root !== true) return zeroSummary('not-root')
    const teams = ctx?.agentTeams
    if (!teams) return zeroSummary('service-unavailable')

    let enabled = false
    try {
      enabled = Boolean(teams.isEnabled(agent))
    } catch {
      return zeroSummary('service-unavailable')
    }
    if (!enabled) {
      if (autoEnable !== true) return zeroSummary('team-disabled')
      try {
        await teams.setEnabled(agent, true)
      } catch (error) {
        return zeroSummary(`enable-failed: ${String(error?.message ?? error)}`)
      }
      if (typeof ledger === 'function') {
        try {
          await ledger({ event: 'team-board-enabled' })
        } catch {
          // a failed ledger write must not undo the enable
        }
      }
    }

    const file = omdPath(workspace, 'team-mirror.json')
    const planKey = planKeyOf(plan)
    const summary = zeroSummary(null)
    await withMappingLock(file, async () => {
      const mapping = await readMapping(file)
      const planMap = typeof mapping[planKey] === 'object' && mapping[planKey] !== null && !Array.isArray(mapping[planKey])
        ? { ...mapping[planKey] }
        : {}
      for (const task of plan.tasks) {
        const known = typeof planMap[task.id] === 'string' ? planMap[task.id] : null
        let view = null
        if (known) {
          try {
            view = await teams.getTask(agent, known)
          } catch {
            view = null // deleted on the board: fall through and recreate
          }
        }
        if (view) {
          if (task.checked && view.status !== 'completed') {
            await teams.updateTask(agent, { taskId: known, expectedRevision: view.revision, action: 'complete' })
            summary.completed += 1
          } else if (!task.checked && view.status === 'completed') {
            await teams.updateTask(agent, { taskId: known, expectedRevision: view.revision, action: 'reopen' })
            summary.reopened += 1
          }
          continue
        }
        const created = await teams.createTask(agent, {
          subject: `${task.id}. ${task.title}`,
          description: [plan.title, task.section, task.category ? `Recommended executor category: ${task.category}` : null]
            .filter(Boolean)
            .join(' — '),
        })
        planMap[task.id] = created.id
        summary.created += 1
      }
      // Prune rows that no longer exist in the plan; the board tasks stay.
      const live = new Set(plan.tasks.map((task) => task.id))
      for (const rowId of Object.keys(planMap)) {
        if (!live.has(rowId)) delete planMap[rowId]
      }
      mapping[planKey] = planMap
      await writeMapping(file, mapping)
    })
    return summary
  } catch (error) {
    return { ...zeroSummary(`error: ${String(error?.message ?? error)}`) }
  }
}
