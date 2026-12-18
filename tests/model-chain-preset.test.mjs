/**
 * Model-chain presets: the data plane of `modelPresets` + `activeModelPreset`.
 *
 * Three guards, one per risk the plan named:
 * - a preset and the single-key pointer round-trip through the real config
 *   store without losing the file's comments (and without degrading to a
 *   whole-document rewrite, which is what a comment-losing write looks like);
 * - the schema and `normalizeConfig` agree on what a preset document is;
 * - `loadConfig` applies the active preset after every layer, so a preset
 *   overrides the user layer and a dangling pointer stays a warning.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseJsonc } from '../src/core/jsonc.js'
import { loadConfig, normalizeConfig, routeFor } from '../src/core/config.js'
import { DEFAULT_CONFIG } from '../src/core/defaults.js'
import { createConfigStore } from '../src/config-page/config-store.js'
import { collectProblems } from '../src/config-page/schema.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const schema = JSON.parse(await fs.readFile(path.join(root, 'schema', 'omd-config.schema.json'), 'utf8'))

/** A throwaway home + workspace pair, optionally pre-filled with config files. */
async function tempLayers(homeConfig = null, workspaceConfig = null) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'omd-preset-'))
  const home = path.join(base, 'home')
  const workspace = path.join(base, 'project')
  await fs.mkdir(path.join(home, '.omd'), { recursive: true })
  await fs.mkdir(path.join(workspace, '.omd'), { recursive: true })
  if (homeConfig !== null) await fs.writeFile(path.join(home, '.omd', 'config.jsonc'), homeConfig)
  if (workspaceConfig !== null) await fs.writeFile(path.join(workspace, '.omd', 'config.jsonc'), workspaceConfig)
  return { home, workspace }
}

// ---------------------------------------------------------------------------
// Preset documents against the schema and normalizeConfig
// ---------------------------------------------------------------------------

test('the schema accepts a preset document and rejects a malformed one', () => {
  const valid = {
    modelPresets: {
      fast: {
        description: 'Fast chain',
        agents: { oracle: { chain: ['strong'] } },
        categories: { deep: { modelRef: 'strong' } },
        models: { catalog: { strong: { provider: 'p', model: 'm' } } },
      },
    },
    activeModelPreset: 'fast',
  }
  assert.deepEqual(collectProblems(schema, valid), [])
  assert.deepEqual(collectProblems(schema, DEFAULT_CONFIG), [], 'the shipped defaults stay schema-valid')

  for (const bad of [
    { modelPresets: { fast: { agents: 'nope' } } },
    { modelPresets: { fast: { agents: { oracle: 'nope' } } } },
    { modelPresets: { fast: { models: { catalog: { a: { provider: 'p' } } } } } },
    { modelPresets: { fast: { nope: 1 } } },
    { activeModelPreset: 5 },
  ]) {
    assert.notDeepEqual(collectProblems(schema, bad), [], `${JSON.stringify(bad)} must be rejected`)
  }

  const typed = collectProblems(schema, { modelPresets: { fast: { agents: { oracle: 'nope' } } } })
  assert.deepEqual(typed[0].path, ['modelPresets', 'fast', 'agents', 'oracle'])
  assert.match(typed[0].message, /modelPresets\.fast\.agents\.oracle must be object/)
})

test('normalizeConfig coerces the preset map and the pointer', () => {
  const coerced = normalizeConfig({
    modelPresets: { a: { description: 'x' }, broken: 'nope' },
    activeModelPreset: '  spaced  ',
  })
  assert.deepEqual(coerced.modelPresets, { a: { description: 'x' } }, 'a non-object preset entry is dropped')
  assert.equal(coerced.activeModelPreset, 'spaced', 'a pointer is trimmed')

  assert.deepEqual(normalizeConfig({ modelPresets: 'nope' }).modelPresets, {})
  assert.deepEqual(normalizeConfig({ modelPresets: [] }).modelPresets, {})
  assert.equal(normalizeConfig({ activeModelPreset: 5 }).activeModelPreset, null)
  assert.equal(normalizeConfig({ activeModelPreset: '  ' }).activeModelPreset, null)
  assert.equal(normalizeConfig({ activeModelPreset: null }).activeModelPreset, null)
  assert.equal(normalizeConfig().activeModelPreset, null)
  assert.deepEqual(normalizeConfig().modelPresets, {})
})

// ---------------------------------------------------------------------------
// Overlay semantics in loadConfig
// ---------------------------------------------------------------------------

const userLayer = '{\n  "agents": { "sisyphus": { "provider": "user-provider", "model": "user-model" } },\n}\n'
const presetLayer = (pointer) => `{\n  "modelPresets": {\n    "p": {\n      "description": "preset pack",\n      "agents": {\n        "sisyphus": { "provider": "preset-provider", "model": "preset-model" },\n        "oracle": { "provider": "preset-provider", "model": "oracle-model" },\n      },\n      "models": { "catalog": { "strong": { "provider": "preset-provider", "model": "preset-model" } } },\n    },\n  },\n  ${pointer},\n}\n`

test('the active preset is applied after every layer and overrides the user layer', async () => {
  const { home, workspace } = await tempLayers(userLayer, presetLayer('"activeModelPreset": "p"'))
  const loaded = await loadConfig({ workspace, home })

  assert.equal(loaded.config.activeModelPreset, 'p')
  assert.equal(loaded.config.agents.sisyphus.model, 'preset-model', 'the preset overrides the user layer')
  assert.equal(loaded.config.agents.sisyphus.provider, 'preset-provider')
  assert.equal(loaded.config.agents.oracle.model, 'oracle-model', 'a preset may add agents no layer configured')
  assert.equal(loaded.config.models.catalog.strong.model, 'preset-model', 'a preset may replace the catalog')
  assert.equal(loaded.config.description, undefined, 'a preset description never becomes a config key')
  assert.deepEqual(
    loaded.diagnostics.filter((entry) => entry.reason === 'unknown-key'),
    [],
    'the overlay introduces no unknown top-level keys',
  )
  assert.deepEqual(routeFor(loaded.config, { agentId: 'sisyphus' }), {
    provider: 'preset-provider',
    model: 'preset-model',
  })
})

test('without a pointer the layers behave exactly as before', async () => {
  const { home, workspace } = await tempLayers(userLayer, presetLayer('"keywordHook": true'))
  const loaded = await loadConfig({ workspace, home })
  assert.equal(loaded.config.activeModelPreset, null)
  assert.equal(loaded.config.agents.sisyphus.model, 'user-model')
  assert.equal(loaded.config.agents.oracle, undefined)
  assert.equal(loaded.config.models.catalog.strong, undefined, 'an inactive preset contributes nothing')
  assert.deepEqual(loaded.diagnostics, [])
})

test('a pointer naming no preset is a warning and the layers still apply', async () => {
  const { home, workspace } = await tempLayers(userLayer, presetLayer('"activeModelPreset": "ghost"'))
  const loaded = await loadConfig({ workspace, home })
  assert.deepEqual(
    loaded.diagnostics.filter((entry) => entry.reason === 'unknown-preset'),
    [{ path: path.resolve(workspace), reason: 'unknown-preset', detail: 'ghost' }],
  )
  assert.equal(loaded.config.agents.sisyphus.model, 'user-model', 'no overlay ran')
  assert.equal(loaded.config.models.catalog.strong, undefined)
})

// ---------------------------------------------------------------------------
// The real write path keeps comments
// ---------------------------------------------------------------------------

test('a preset and the single-key pointer round-trip without a rewrite', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'omd-preset-'))
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'omd-preset-'))
  const file = path.join(workspace, '.omd', 'config.jsonc')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(
    file,
    '{\n  // keep this comment\n  "keywordHook": true,\n  "delegation": {\n    "maxConcurrent": 3,\n  },\n}\n',
  )
  const store = createConfigStore({ home })

  const preset = {
    modelPresets: {
      fast: {
        description: 'Fast chain',
        agents: { oracle: { chain: ['strong'] } },
        models: { catalog: { strong: { provider: 'deepseek-account', model: 'deepseek-v4' } } },
      },
    },
  }
  const saved = await store.write(workspace, preset, [])
  assert.equal(saved.ok, true)
  assert.equal(saved.write.mode, 'patch', 'a preset write splices, it does not rewrite the file')

  const switched = await store.write(workspace, { activeModelPreset: 'fast' }, [])
  assert.equal(switched.ok, true)
  assert.deepEqual(switched.write, { mode: 'patch', keys: ['activeModelPreset'], unset: [] })
  assert.equal(switched.config.activeModelPreset, 'fast')
  assert.equal(switched.config.agents.oracle.chain[0], 'strong', 'the pointer the file just wrote is applied')

  const text = await fs.readFile(file, 'utf8')
  assert.match(text, /\/\/ keep this comment/, 'the comment survives both writes')
  const parsed = parseJsonc(text)
  assert.equal(parsed.activeModelPreset, 'fast')
  assert.deepEqual(parsed.modelPresets.fast.agents.oracle.chain, ['strong'])

  const cleared = await store.write(workspace, {}, [['activeModelPreset']])
  assert.equal(cleared.ok, true)
  assert.equal(cleared.config.activeModelPreset, null, 'removing the pointer falls back to the default')
  assert.equal(cleared.config.agents.sisyphus, undefined, 'the preset no longer applies')
  assert.equal((parseJsonc(await fs.readFile(file, 'utf8'))).activeModelPreset, undefined)
  assert.match(await fs.readFile(file, 'utf8'), /\/\/ keep this comment/)
})
