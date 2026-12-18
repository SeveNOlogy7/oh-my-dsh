/**
 * The settings page's version line and its upgrade control.
 *
 * The page shows the installed package version, lights green when the registry
 * knows a newer one, and can replace the installed package through the
 * profile's own package manager — while a source checkout or a `link:`
 * development install refuses with an actionable message instead.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { parseConfigInput } from '../src/config-page/index.js'
import {
  CONFIG_ROUTE,
  createConfigTransport,
} from '../src/config-page/transport.js'
import {
  fetchLatestVersion,
  isNewerVersion,
  packageInfo,
  performUpgrade,
  planUpgrade,
} from '../src/config-page/upgrade.js'
import { createConfigPage } from '../src/config-page/index.js'

/**
 * An installed-package fixture: a package directory of the given shape inside
 * a profile's `node_modules`, with the profile's dependency row and lockfile
 * under the caller's control.
 */
async function installedPackage({ dependency = '^1.0.0', lockfile = 'pnpm-lock.yaml', git = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omd-upgrade-'))
  const profileDir = path.join(root, 'profile')
  const packageRoot = path.join(profileDir, 'node_modules', '@scope', 'omd-fixture')
  await fs.mkdir(packageRoot, { recursive: true })
  await fs.writeFile(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({ name: '@scope/omd-fixture', version: '1.2.3' }),
  )
  if (git) await fs.mkdir(path.join(packageRoot, '.git'))
  await fs.writeFile(
    path.join(profileDir, 'package.json'),
    JSON.stringify({ name: 'dsh-profile-test', private: true, dependencies: { '@scope/omd-fixture': dependency } }),
  )
  if (lockfile) await fs.writeFile(path.join(profileDir, lockfile), '')
  return { root, profileDir, packageRoot }
}

test('parseConfigInput recognizes the page-transport upgrade line', () => {
  assert.deepEqual(parseConfigInput('upgrade'), { kind: 'upgrade' })
  assert.equal(parseConfigInput('upgradeX').kind, 'usage')
})

test('packageInfo reads name and version from the package root', async () => {
  const { packageRoot } = await installedPackage()
  assert.deepEqual(packageInfo(packageRoot), { name: '@scope/omd-fixture', version: '1.2.3' })
  assert.equal(packageInfo(path.join(packageRoot, 'nope')), null)
})

test('isNewerVersion compares dotted versions and ranks pre-releases lower', () => {
  assert.equal(isNewerVersion('0.2.4', '0.2.3'), true)
  assert.equal(isNewerVersion('0.10.0', '0.9.9'), true)
  assert.equal(isNewerVersion('0.2.3', '0.2.3'), false)
  assert.equal(isNewerVersion('0.2.2', '0.2.3'), false)
  assert.equal(isNewerVersion('1.0.0-rc1', '1.0.0'), false, 'a pre-release of the same numbers is older')
  assert.equal(isNewerVersion('1.0.0', '1.0.0-rc1'), true)
  assert.equal(isNewerVersion(null, '0.2.3'), false, 'an unknown latest never offers an upgrade')
})

test('fetchLatestVersion resolves the registry version and degrades to null', async () => {
  const ok = await fetchLatestVersion('@scope/omd-fixture', {
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: '9.9.9' }) }),
  })
  assert.equal(ok, '9.9.9')
  assert.equal(
    await fetchLatestVersion('@scope/omd-fixture', { fetchImpl: async () => { throw new Error('offline') } }),
    null,
  )
  assert.equal(await fetchLatestVersion('@scope/omd-fixture', { fetchImpl: async () => ({ ok: false }) }), null)
  assert.equal(
    await fetchLatestVersion('https://evil.example/x', { fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }),
    null,
    'a non-package identifier is refused before any request',
  )
})

test('planUpgrade finds the profile, the dependency row, and the package manager', async () => {
  const { packageRoot, profileDir } = await installedPackage()
  const plan = planUpgrade(packageRoot)
  assert.equal(plan.ok, true)
  assert.equal(plan.name, '@scope/omd-fixture')
  assert.equal(plan.version, '1.2.3')
  assert.equal(plan.profileDir, profileDir)
  assert.equal(plan.pm, 'pnpm')

  const npmManaged = await installedPackage({ lockfile: 'package-lock.json' })
  assert.equal(planUpgrade(npmManaged.packageRoot).pm, 'npm')
  const yarnManaged = await installedPackage({ lockfile: 'yarn.lock' })
  assert.equal(planUpgrade(yarnManaged.packageRoot).pm, 'yarn')
})

test('planUpgrade refuses a git source checkout, a linked install, and an unmanaged copy', async () => {
  const checkout = await installedPackage({ git: true })
  const refused = planUpgrade(checkout.packageRoot)
  assert.equal(refused.ok, false)
  assert.equal(refused.kind, 'source-checkout')
  assert.match(refused.message, /git pull/)

  const linked = await installedPackage({ dependency: 'link:E:/dev/omd' })
  const linkRefusal = planUpgrade(linked.packageRoot)
  assert.equal(linkRefusal.ok, false)
  assert.equal(linkRefusal.kind, 'linked')
  assert.match(linkRefusal.message, /link:/)

  const stray = await installedPackage({ dependency: 'not-a-real-row' })
  stray.profileDir = path.join(stray.root, 'profile')
  const manual = path.join(stray.root, 'vendor', 'omd-fixture')
  await fs.mkdir(manual, { recursive: true })
  await fs.writeFile(path.join(manual, 'package.json'), JSON.stringify({ name: '@scope/omd-fixture', version: '1.2.3' }))
  const unmanaged = planUpgrade(manual)
  assert.equal(unmanaged.ok, false)
  assert.equal(unmanaged.kind, 'unmanaged')
})

test('performUpgrade runs the profile package manager and answers restart-needed', async () => {
  const { packageRoot } = await installedPackage()
  const commands = []
  const upgrade = await performUpgrade({
    packageRoot,
    target: '1.3.0',
    runner: async (pm, command, cwd, timeout) => {
      commands.push({ pm, command, cwd, timeout })
      return { code: 0, output: `+ @scope/omd-fixture@1.3.0` }
    },
  })
  assert.equal(upgrade.ok, true)
  assert.equal(upgrade.upgradedTo, '1.3.0')
  assert.equal(upgrade.restartNeeded, true)
  assert.deepEqual(commands, [
    { pm: 'pnpm', command: 'add @scope/omd-fixture@1.3.0', cwd: path.dirname(path.dirname(path.dirname(packageRoot))), timeout: 300000 },
  ])

  const failed = await performUpgrade({
    packageRoot,
    target: '1.3.0',
    runner: async () => ({ code: 1, output: 'EPERM' }),
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.kind, 'command-failed')
  assert.match(failed.message, /code 1/)

  const current = await performUpgrade({
    packageRoot,
    target: '1.2.3',
    runner: async () => ({ code: 0, output: '' }),
  })
  assert.equal(current.ok, false)
  assert.equal(current.kind, 'already-current')
})

test('performUpgrade without a target resolves latest through the registry', async () => {
  const { packageRoot } = await installedPackage()
  const upgrade = await performUpgrade({
    packageRoot,
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: '2.0.0' }) }),
    runner: async (pm, command) => {
      assert.match(command, /@scope\/omd-fixture@2\.0\.0$/)
      return { code: 0, output: '' }
    },
  })
  assert.equal(upgrade.ok, true)
  assert.equal(upgrade.upgradedTo, '2.0.0')

  const offline = await performUpgrade({
    packageRoot,
    fetchImpl: async () => { throw new Error('offline') },
    runner: async () => ({ code: 0, output: '' }),
  })
  assert.equal(offline.ok, false)
  assert.equal(offline.kind, 'no-target')
})

test('a refused upgrade (a source checkout) is a 200 outcome the page can show', async () => {
  const checkout = await installedPackage({ git: true })
  const workspace = path.join(checkout.root, 'ws')
  await fs.mkdir(path.join(workspace, '.omd'), { recursive: true })
  const handler = createConfigTransport(
    { get: (name) => (name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined) },
    {
      page: createConfigPage({ home: os.tmpdir(), packageRoot: checkout.root }),
      packageRoot: checkout.packageRoot,
    },
  )
  const response = await handler(
    new Request(`http://127.0.0.1${CONFIG_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ line: '/omd-config upgrade' }),
    }),
  )
  assert.equal(response.status, 200, 'a refusal is an outcome, not a protocol error')
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.upgrade.kind, 'source-checkout')
  assert.match(body.upgrade.message, /git pull/)
})

test('a successful upgrade answers the new version and restart hint', async () => {
  const install = await installedPackage()
  const workspace = path.join(install.root, 'ws')
  await fs.mkdir(path.join(workspace, '.omd'), { recursive: true })
  const handler = createConfigTransport(
    { get: (name) => (name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined) },
    {
      page: createConfigPage({ home: os.tmpdir(), packageRoot: install.root }),
      packageRoot: install.packageRoot,
      upgradeOptions: {
        target: '1.4.0',
        runner: async () => ({ code: 0, output: 'installed' }),
      },
    },
  )
  const response = await handler(
    new Request(`http://127.0.0.1${CONFIG_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ line: '/omd-config upgrade' }),
    }),
  )
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.upgrade.upgradedTo, '1.4.0')
  assert.equal(body.upgrade.restartNeeded, true)
})

test('a read carries the package section with the registry latest', async () => {
  const install = await installedPackage()
  const workspace = path.join(install.root, 'ws')
  await fs.mkdir(path.join(workspace, '.omd'), { recursive: true })
  const handler = createConfigTransport(
    { get: (name) => (name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined) },
    {
      page: createConfigPage({ home: os.tmpdir(), packageRoot: install.root }),
      packageRoot: install.packageRoot,
      latestFetchOptions: { fetchImpl: async () => ({ ok: true, json: async () => ({ version: '1.9.0' }) }) },
    },
  )
  const response = await handler(
    new Request(`http://127.0.0.1${CONFIG_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ line: '/omd-config' }),
    }),
  )
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.package, { name: '@scope/omd-fixture', version: '1.2.3', latest: '1.9.0', updateAvailable: true })
})

test('a read with no registry answer carries the section without an upgrade offer', async () => {
  const install = await installedPackage()
  const workspace = path.join(install.root, 'ws')
  await fs.mkdir(path.join(workspace, '.omd'), { recursive: true })
  const handler = createConfigTransport(
    { get: (name) => (name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined) },
    {
      page: createConfigPage({ home: os.tmpdir(), packageRoot: install.root }),
      packageRoot: install.packageRoot,
      latestFetchOptions: { fetchImpl: async () => { throw new Error('offline') } },
    },
  )
  const response = await handler(
    new Request(`http://127.0.0.1${CONFIG_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ line: '/omd-config' }),
    }),
  )
  const body = await response.json()
  assert.deepEqual(body.package, { name: '@scope/omd-fixture', version: '1.2.3', latest: null, updateAvailable: false })
})
