import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { syncPlanToTeamBoard } from '../src/state/team-mirror.js'
import { parsePlan } from '../src/state/plan.js'
import { readJsonSafe } from '../src/core/atomic.js'

async function makeWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omd-team-mirror-'))
  const workspace = path.join(root, 'project')
  await fs.mkdir(workspace, { recursive: true })
  return { root, workspace }
}

const PLAN_DOC = `---
plan: Demo
status: approved
---
# Plan: Demo

## TODOs
- [ ] 1. First thing
  Recommended task executor category: deep
- [ ] 2. Second thing
- [x] 3. Already done
`

function planDoc(text = PLAN_DOC, source = 'E:\\ws\\.omd\\plans\\demo.md') {
  return parsePlan(text, source)
}

/** A fake Agent Teams service that records every call and answers like the Host one. */
function fakeTeams({ enabled = true, failEnable = false } = {}) {
  const calls = { create: [], update: [], setEnabled: 0 }
  const board = new Map()
  let revision = 0
  const teams = {
    isEnabled: () => enabled,
    setEnabled: async (_agent, value) => {
      calls.setEnabled += 1
      if (failEnable) throw new Error('TEAM_DISABLED')
      enabled = Boolean(value)
    },
    createTask: async (_agent, payload) => {
      calls.create.push(payload)
      revision += 1
      const view = {
        id: `t${revision}`,
        revision,
        subject: payload.subject,
        description: payload.description,
        status: 'pending',
        blockedBy: [],
        ready: true,
      }
      board.set(view.id, { ...view })
      return { ...view }
    },
    getTask: async (_agent, id) => {
      const view = board.get(id)
      if (!view) throw new Error(`unknown task ${id}`)
      return { ...view }
    },
    listTasks: async () => [...board.values()].map((view) => ({ ...view })),
    updateTask: async (_agent, { taskId, expectedRevision, action }) => {
      calls.update.push({ taskId, expectedRevision, action })
      const view = board.get(taskId)
      if (!view) throw new Error(`unknown task ${taskId}`)
      if (view.revision !== expectedRevision) throw new Error('revision conflict')
      view.revision += 1
      view.status = action === 'complete' ? 'completed' : 'pending'
      return { ...view }
    },
  }
  return { teams, calls, board }
}

function makeEnv({ teams, root = true } = {}) {
  const agent = {}
  const ledgerEvents = []
  const ctx = { agentTeams: teams }
  const ledger = (event) => {
    ledgerEvents.push(event)
    return Promise.resolve()
  }
  return { ctx, agent, ledger, ledgerEvents }
}

test('creates one board task per plan row, persists the mapping, and is idempotent', async () => {
  const { workspace } = await makeWorkspace()
  const { teams, calls } = fakeTeams()
  const { ctx, agent, ledger } = makeEnv({ teams })
  const plan = planDoc()

  const first = await syncPlanToTeamBoard({ ctx, agent, root: true, plan, workspace, autoEnable: false, ledger })
  assert.equal(first.created, 3)
  assert.equal(first.completed, 0)
  assert.equal(first.reopened, 0)
  assert.equal(first.skipped, 0)
  assert.equal(first.reason, null)
  assert.equal(calls.create.length, 3)
  assert.equal(calls.create[0].subject, '1. First thing')
  assert.equal(calls.create[0].description, 'Demo — TODOs — Recommended executor category: deep')
  assert.equal(calls.create[1].subject, '2. Second thing')

  const mappingRead = await readJsonSafe(path.join(workspace, '.omd', 'team-mirror.json'))
  assert.equal(mappingRead.ok, true)
  const mapping = mappingRead.value
  assert.deepEqual(Object.keys(mapping), ['demo.md'])
  assert.equal(Object.keys(mapping['demo.md']).length, 3)

  const second = await syncPlanToTeamBoard({ ctx, agent, root: true, plan, workspace, autoEnable: false, ledger })
  assert.equal(second.created, 0, 'the second sync creates nothing')
  assert.equal(calls.create.length, 3)
})

test('a row checked later is completed, and unchecked again is reopened', async () => {
  const { workspace } = await makeWorkspace()
  const { teams, calls } = fakeTeams()
  const { ctx, agent, ledger } = makeEnv({ teams })
  await syncPlanToTeamBoard({ ctx, agent, root: true, plan: planDoc(), workspace, autoEnable: false, ledger })

  const checked = PLAN_DOC.replace('- [ ] 2. Second thing', '- [x] 2. Second thing')
  const done = await syncPlanToTeamBoard({ ctx, agent, root: true, plan: planDoc(checked), workspace, autoEnable: false, ledger })
  // Row 3 was already checked in the base plan, so its board task closes too.
  assert.equal(done.completed, 2)
  assert.equal(done.reopened, 0)
  assert.deepEqual(
    calls.update.find((call) => call.taskId === 't2'),
    { taskId: 't2', expectedRevision: 2, action: 'complete' },
  )

  const reopened = await syncPlanToTeamBoard({ ctx, agent, root: true, plan: planDoc(), workspace, autoEnable: false, ledger })
  assert.equal(reopened.reopened, 1)
  assert.deepEqual(
    calls.update.find((call) => call.taskId === 't2' && call.action === 'reopen'),
    { taskId: 't2', expectedRevision: 3, action: 'reopen' },
  )
})

test('mapping entries for rows that left the plan are pruned, board tasks stay', async () => {
  const { workspace } = await makeWorkspace()
  const { teams, board } = fakeTeams()
  const { ctx, agent, ledger } = makeEnv({ teams })
  await syncPlanToTeamBoard({ ctx, agent, root: true, plan: planDoc(), workspace, autoEnable: false, ledger })

  const pruned = PLAN_DOC.replace('- [ ] 2. Second thing\n', '')
  const result = await syncPlanToTeamBoard({ ctx, agent, root: true, plan: planDoc(pruned), workspace, autoEnable: false, ledger })
  assert.equal(result.created, 0)
  const mapping = (await readJsonSafe(path.join(workspace, '.omd', 'team-mirror.json'))).value
  assert.deepEqual(Object.keys(mapping['demo.md']).sort(), ['1', '3'])
  assert.equal(board.size, 3, 'no board task is deleted')
})

test('a deleted board task is recreated through the mapping miss', async () => {
  const { workspace } = await makeWorkspace()
  const { teams, calls, board } = fakeTeams()
  const { ctx, agent, ledger } = makeEnv({ teams })
  await syncPlanToTeamBoard({ ctx, agent, root: true, plan: planDoc(), workspace, autoEnable: false, ledger })
  board.delete('t1')

  const result = await syncPlanToTeamBoard({ ctx, agent, root: true, plan: planDoc(), workspace, autoEnable: false, ledger })
  assert.equal(result.created, 1)
  assert.equal(calls.create.length, 4)
})

test('skip reasons: no plan, non-root, no service, team disabled without auto-enable', async () => {
  const { workspace } = await makeWorkspace()
  const { teams } = fakeTeams()
  const { ctx, agent, ledger } = makeEnv({ teams })
  const plan = planDoc()

  const noPlan = await syncPlanToTeamBoard({ ctx, agent, root: true, plan: null, workspace, autoEnable: false, ledger })
  assert.equal(noPlan.reason, 'no-plan')

  const notRoot = await syncPlanToTeamBoard({ ctx, agent, root: false, plan, workspace, autoEnable: false, ledger })
  assert.equal(notRoot.reason, 'not-root')

  const noService = await syncPlanToTeamBoard({ ctx: {}, agent, root: true, plan, workspace, autoEnable: false, ledger })
  assert.equal(noService.reason, 'service-unavailable')

  const disabled = fakeTeams({ enabled: false })
  const disabledEnv = makeEnv({ teams: disabled.teams })
  const teamOff = await syncPlanToTeamBoard({
    ctx: disabledEnv.ctx,
    agent: disabledEnv.agent,
    root: true,
    plan,
    workspace,
    autoEnable: false,
    ledger: disabledEnv.ledger,
  })
  assert.equal(teamOff.reason, 'team-disabled')
  assert.equal(disabled.calls.setEnabled, 0, 'autoEnable=false never touches setEnabled')
})

test('autoEnable turns a disabled board on, records the ledger event, and creates tasks', async () => {
  const { workspace } = await makeWorkspace()
  const { teams, calls } = fakeTeams({ enabled: false })
  const { ctx, agent, ledger, ledgerEvents } = makeEnv({ teams })
  const result = await syncPlanToTeamBoard({ ctx, agent, root: true, plan: planDoc(), workspace, autoEnable: true, ledger })

  assert.equal(calls.setEnabled, 1)
  assert.deepEqual(ledgerEvents, [{ event: 'team-board-enabled' }])
  assert.equal(result.created, 3)

  const failed = fakeTeams({ enabled: false, failEnable: true })
  const failedEnv = makeEnv({ teams: failed.teams })
  const enableFailed = await syncPlanToTeamBoard({
    ctx: failedEnv.ctx,
    agent: failedEnv.agent,
    root: true,
    plan: planDoc(),
    workspace,
    autoEnable: true,
    ledger: failedEnv.ledger,
  })
  assert.equal(enableFailed.reason, 'enable-failed: TEAM_DISABLED')
  assert.equal(failedEnv.ledgerEvents.length, 0)
})

test('a service that throws mid-run is reported as an error summary, never thrown', async () => {
  const { workspace } = await makeWorkspace()
  const agent = {}
  const ctx = {
    agentTeams: {
      isEnabled: () => true,
      createTask: async () => {
        throw new Error('boom')
      },
    },
  }
  const result = await syncPlanToTeamBoard({ ctx, agent, root: true, plan: planDoc(), workspace, autoEnable: false, ledger: () => {} })
  assert.equal(result.skipped, 1)
  assert.equal(result.reason, 'error: boom')
})
