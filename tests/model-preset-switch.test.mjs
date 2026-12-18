import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../src/runtime/index.js'
import { createFakeContext, emit, emitWaterfall } from './helpers/fake-context.mjs'

async function setup(agent = 'sisyphus', { config } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omd-preset-'))
  const workspace = path.join(root, 'project')
  await fs.mkdir(workspace, { recursive: true })
  if (config) {
    await fs.mkdir(path.join(workspace, '.omd'), { recursive: true })
    await fs.writeFile(path.join(workspace, '.omd', 'config.jsonc'), JSON.stringify(config))
  }
  const { ctx, agent: agentHandle, state } = createFakeContext({ cwd: workspace, agentPreset: `omd-${agent}` })
  for (const name of ['read', 'write', 'edit', 'pwsh', 'grep', 'glob', 'todo_write']) {
    state.tools.push({ name, description: name, parameters: { type: 'object' } })
  }
  const dispose = apply(ctx, { agent })
  await new Promise((resolve) => setTimeout(resolve, 30))
  await emit(ctx, 'agent/created', { agent: agentHandle })
  await new Promise((resolve) => setTimeout(resolve, 10))
  return { root, workspace, ctx, agent: agentHandle, state, dispose }
}

const PRESET_CONFIG = {
  models: {
    catalog: {
      strong: { provider: 'primary-provider', model: 'primary-model', reasoningEffort: 'max' },
      backup: { provider: 'backup-provider', model: 'backup-model' },
    },
  },
  agents: {
    oracle: { chain: ['strong', 'backup'] },
  },
  modelPresets: {
    'budget-chain': {
      description: 'Primary and fallback swapped for cost control.',
      agents: { oracle: { chain: ['backup', 'strong'] } },
    },
  },
}

test('omd_model_preset switches the chain and the next step uses the new preset', async () => {
  const env = await setup('oracle', { config: PRESET_CONFIG })
  try {
    const tool = env.state.tools.find((entry) => entry.name === 'omd_model_preset')
    assert.ok(tool, 'omd_model_preset is registered')

    // Before the switch: chain A's primary is the recorded next-step selection.
    assert.deepEqual(env.state.modelSelections.at(-1), {
      provider: 'primary-provider',
      model: 'primary-model',
      reasoningEffort: 'max',
    })
    const firstSelection = env.state.modelSelections[0]
    const stateBefore = env.dispose.runtime.states.get(env.agent.id)
    assert.ok(stateBefore, 'the runtime state exists before the switch')

    // status before the switch
    const statusBefore = await tool.execute({ action: 'status' }, { agent: env.agent, signal: new AbortController().signal })
    assert.match(statusBefore, /active preset: \(none\)/)
    assert.match(statusBefore, /chain \(agent\): primary-provider\/primary-model/)

    // list shows the preset and the active pointer
    const list = await tool.execute({ action: 'list' }, { agent: env.agent, signal: new AbortController().signal })
    assert.match(list, /budget-chain: Primary and fallback swapped for cost control\./)
    assert.doesNotMatch(list, /budget-chain \(active\)/)

    // switch to the preset
    const result = await tool.execute(
      { action: 'switch', name: 'budget-chain' },
      { agent: env.agent, signal: new AbortController().signal },
    )
    assert.match(result, /model preset switched to budget-chain/)

    // The pointer is on disk before the memory refresh ran.
    const fileText = await fs.readFile(path.join(env.workspace, '.omd', 'config.jsonc'), 'utf8')
    assert.match(fileText, /"activeModelPreset": "budget-chain"/)

    // The NEXT step's recorded selection is the preset's chainFor result...
    assert.deepEqual(env.state.modelSelections.at(-1), {
      provider: 'backup-provider',
      model: 'backup-model',
    })
    // ...and the previous selection was not rewritten.
    assert.equal(env.state.modelSelections.length, 2)
    assert.deepEqual(env.state.modelSelections[0], firstSelection)

    // The state object was updated in place: same reference, chain cache cleared.
    const stateAfter = env.dispose.runtime.states.get(env.agent.id)
    assert.equal(stateAfter, stateBefore, 'the state object must not be rebuilt')
    assert.equal(stateAfter.modelChain, null, 'the model chain cache is cleared')
    assert.equal(stateAfter.config.activeModelPreset, 'budget-chain')

    // The next request keeps the recorded preset selection.
    const seed = { provider: 'backup-provider', model: 'backup-model' }
    const proposal = await emitWaterfall(env.ctx, 'agent/request', { agent: env.agent }, seed)
    assert.deepEqual(proposal, seed, 'the request must not change the fixed route')
    await emit(env.ctx, 'agent/turn-stopping', { agent: env.agent })
    assert.deepEqual(env.state.modelSelections.at(-1), {
      provider: 'backup-provider',
      model: 'backup-model',
    })

    // status after the switch
    const statusAfter = await tool.execute({ action: 'status' }, { agent: env.agent, signal: new AbortController().signal })
    assert.match(statusAfter, /active preset: budget-chain/)
    assert.match(statusAfter, /chain \(agent\): backup-provider\/backup-model/)

    // The switch is logged (the append is fire-and-forget, so poll for it).
    const day = new Date().toISOString().slice(0, 10)
    const logFile = path.join(env.workspace, '.omd', 'logs', `omd-${day}.jsonl`)
    let logText = ''
    for (let attempt = 0; attempt < 200 && !logText; attempt += 1) {
      logText = await fs.readFile(logFile, 'utf8').catch(() => '')
      if (!logText) await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(logText, 'the OMD log file exists')
    const events = logText.trim().split('\n').map((line) => JSON.parse(line))
    const switched = events.find((event) => event.event === 'model_preset_switched')
    assert.ok(switched, 'the model_preset_switched event is logged')
    assert.equal(switched.preset, 'budget-chain')
    assert.equal(switched.agentId, env.agent.id)
  } finally {
    env.dispose()
  }
})

test('omd_model_preset switch rejects an unknown preset without writing', async () => {
  const env = await setup('oracle', { config: PRESET_CONFIG })
  try {
    const tool = env.state.tools.find((entry) => entry.name === 'omd_model_preset')
    const configFile = path.join(env.workspace, '.omd', 'config.jsonc')
    const before = await fs.readFile(configFile, 'utf8')
    assert.equal(env.state.modelSelections.length, 1)

    await assert.rejects(
      () => tool.execute({ action: 'switch', name: 'missing-preset' }, { agent: env.agent, signal: new AbortController().signal }),
      /unknown model preset: missing-preset/,
    )
    assert.equal(await fs.readFile(configFile, 'utf8'), before, 'a refused switch must not touch the file')
    assert.equal(env.state.modelSelections.length, 1, 'no new selection was recorded')
    assert.equal(env.dispose.runtime.states.get(env.agent.id).config.activeModelPreset, null)
  } finally {
    env.dispose()
  }
})

test('omd_model_preset validates its arguments', async () => {
  const env = await setup('oracle', { config: PRESET_CONFIG })
  try {
    const tool = env.state.tools.find((entry) => entry.name === 'omd_model_preset')
    assert.deepEqual(tool.parameters.properties.action.enum, ['list', 'switch', 'status'])
    assert.deepEqual(tool.parameters.required, ['action'])

    await assert.rejects(
      () => tool.execute({ action: 'switch' }, { agent: env.agent, signal: new AbortController().signal }),
      /name is required for action=switch/,
    )
    await assert.rejects(
      () => tool.execute({ action: 'bogus' }, { agent: env.agent, signal: new AbortController().signal }),
      /unknown action: bogus/,
    )
  } finally {
    env.dispose()
  }
})
