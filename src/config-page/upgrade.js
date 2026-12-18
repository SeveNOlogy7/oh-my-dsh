/**
 * Version facts and the self-upgrade the settings page offers.
 *
 * The page shows the installed package version and, when the npm registry
 * knows a newer one, a green-lit upgrade control. Upgrading means replacing
 * the OMD package inside the DSH profile that installed it — the profile owns
 * a `package.json` whose dependency rows are the installed plugins, so the
 * upgrade runs the profile's own package manager in the profile directory.
 *
 * Two installs deliberately refuse:
 * - a source checkout (the package root is a git repository) — it updates by
 *   `git pull`, not by npm;
 * - a `link:`/`file:` dependency (a development link) — a registry install
 *   would overwrite the link and silently diverge from the linked checkout.
 */
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const DEFAULT_PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url))

const REGISTRY_BASE = 'https://registry.npmjs.org'

/** Identifiers cross a shell command line, so keep them to known shapes. */
const NAME_PATTERN = /^@?[a-z0-9][a-z0-9._/-]*$/i
const VERSION_PATTERN = /^[0-9]+(\.[0-9]+)*(-[0-9A-Za-z.-]+)?$/ 

/**
 * The OMD package's own `{name, version}`, read from its `package.json`.
 * @returns `{name, version}` or `null` when the file cannot be read.
 */
export function packageInfo(packageRoot = DEFAULT_PACKAGE_ROOT) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
    const name = typeof pkg.name === 'string' && NAME_PATTERN.test(pkg.name) ? pkg.name : null
    const version = typeof pkg.version === 'string' && VERSION_PATTERN.test(pkg.version) ? pkg.version : null
    if (name === null || version === null) return null
    return { name, version }
  } catch {
    return null
  }
}

/**
 * The registry's latest published version of one package, best-effort.
 *
 * Network is a bonus, never a gate: any failure (offline, timeout, registry
 * hiccup) resolves `null` and the page simply shows the installed version.
 */
export async function fetchLatestVersion(
  name,
  { fetchImpl = globalThis.fetch, registryBase = REGISTRY_BASE, timeoutMs = 5000 } = {},
) {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) return null
  if (typeof fetchImpl !== 'function') return null
  try {
    const response = await fetchImpl(`${registryBase}/${name}/latest`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return null
    const body = await response.json()
    const version = body?.version
    return typeof version === 'string' && VERSION_PATTERN.test(version) ? version : null
  } catch {
    return null
  }
}

/**
 * True when `candidate` is a release after `current`.
 *
 * Compares dotted numeric parts; a pre-release of the same numbers counts as
 * older than the release (`1.2.4-rc1 < 1.2.4`), which is the only comparison
 * this page needs — it never ranks two pre-releases against each other.
 */
export function isNewerVersion(candidate, current) {
  if (typeof candidate !== 'string' || typeof current !== 'string') return false
  const parse = (value) => {
    const [core, pre = ''] = value.split('-', 2)
    const parts = core.split('.').map((part) => Number.parseInt(part, 10))
    return { parts, pre }
  }
  const a = parse(candidate)
  const b = parse(current)
  const length = Math.max(a.parts.length, b.parts.length)
  for (let index = 0; index < length; index += 1) {
    const left = Number.isFinite(a.parts[index]) ? a.parts[index] : 0
    const right = Number.isFinite(b.parts[index]) ? b.parts[index] : 0
    if (left !== right) return left > right
  }
  // Same numbers: a pre-release is older than the plain release.
  return a.pre === '' && b.pre !== ''
}

/**
 * Where the package was installed from, and how to replace it.
 *
 * @returns `{ok:true, name, version, profileDir, pm, dependency}` for an
 *   npm-managed install, or `{ok:false, kind, message}` naming why this
 *   install refuses the upgrade.
 */
export function planUpgrade(packageRoot = DEFAULT_PACKAGE_ROOT) {
  const info = packageInfo(packageRoot)
  if (info === null) return { ok: false, kind: 'unreadable', message: 'the OMD package.json could not be read' }
  if (existsSync(path.join(packageRoot, '.git'))) {
    return {
      ok: false,
      kind: 'source-checkout',
      message: 'this install is a git source checkout: update it with git pull and restart DSH',
    }
  }
  const modulesDir = path.dirname(path.dirname(path.resolve(packageRoot)))
  if (path.basename(modulesDir) !== 'node_modules') {
    return {
      ok: false,
      kind: 'unmanaged',
      message: 'the plugin package is not inside a profile node_modules directory, so no package manager can replace it',
    }
  }
  const profileDir = path.dirname(modulesDir)
  let profile = null
  try {
    profile = JSON.parse(readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
  } catch {
    profile = null
  }
  const deps = profile && typeof profile === 'object' ? { ...(profile.devDependencies ?? {}), ...(profile.dependencies ?? {}) } : {}
  const dependency = Object.hasOwn(deps, info.name) ? deps[info.name] : undefined
  if (typeof dependency !== 'string') {
    return {
      ok: false,
      kind: 'not-a-dependency',
      message: `the profile at ${profileDir} does not list ${info.name} as a dependency, so a package-manager upgrade would not update this install`,
    }
  }
  if (/^(link|file):/i.test(dependency)) {
    return {
      ok: false,
      kind: 'linked',
      message: `the profile depends on ${info.name} via "${dependency}" (a development link): update the linked checkout with git pull and restart DSH`,
    }
  }
  const pm = existsSync(path.join(profileDir, 'pnpm-lock.yaml'))
    ? 'pnpm'
    : existsSync(path.join(profileDir, 'yarn.lock'))
      ? 'yarn'
      : 'npm'
  return { ok: true, name: info.name, version: info.version, profileDir, pm, dependency }
}

/**
 * Run one package-manager command and collect its exit code and output tail.
 * @returns `{code, output}` — `code` is `null` when the process could not
 *   start or timed out (then `output` carries the reason).
 */
function runPackageManager(pm, argumentLine, cwd, timeoutMs) {
  return new Promise((resolve) => {
    // The profile runs on Windows hosts too, so the command goes through the
    // shell; every interpolated token was pattern-checked before this point.
    const child = spawn(`${pm} ${argumentLine}`, { cwd, shell: true, windowsHide: true })
    let output = ''
    const append = (chunk) => {
      output += String(chunk)
      if (output.length > 8000) output = output.slice(-8000)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    const timer = setTimeout(() => {
      output += `\n${pm} timed out after ${Math.round(timeoutMs / 1000)}s`
      child.kill()
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: null, output: `${output}\n${String(error?.message ?? error)}`.trim() })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, output: output.trim() })
    })
  })
}

/**
 * Replace the installed package with `target` (default: the registry's
 * `latest`) using the profile's own package manager.
 *
 * @param options.packageRoot - the OMD package directory to replace.
 * @param options.target - version to install, or `null` for `latest`.
 * @param options.latestVersion - already-known latest version, so the page's
 *   read and its upgrade cannot disagree about what "latest" is.
 * @param options.fetchImpl / registryBase - injection points for tests.
 * @returns `{ok, upgradedTo?, restartNeeded?, output?, kind?, message?}`.
 */
export async function performUpgrade({
  packageRoot = DEFAULT_PACKAGE_ROOT,
  target = null,
  latestVersion = null,
  fetchImpl = globalThis.fetch,
  registryBase = REGISTRY_BASE,
  runner = null,
} = {}) {
  const plan = planUpgrade(packageRoot)
  if (plan.ok === false) return { ok: false, ...plan }
  let version = target
  if (version === null || version === 'latest') {
    version =
      latestVersion ?? (await fetchLatestVersion(plan.name, { fetchImpl, registryBase }))
  }
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    return { ok: false, kind: 'no-target', message: 'the latest published version could not be determined', plan }
  }
  if (!isNewerVersion(version, plan.version)) {
    return { ok: false, kind: 'already-current', message: `the installed ${plan.version} is not older than ${version}`, plan }
  }
  const command = plan.pm === 'pnpm' ? `add ${plan.name}@${version}` : plan.pm === 'yarn' ? `add ${plan.name}@${version}` : `install ${plan.name}@${version}`
  const run = typeof runner === 'function' ? runner : runPackageManager
  const outcome = await run(plan.pm, command, plan.profileDir, 300000)
  if (outcome.code !== 0) {
    return {
      ok: false,
      kind: 'command-failed',
      message: outcome.code === null ? 'the package manager could not run' : `the package manager exited with code ${outcome.code}`,
      plan,
      output: outcome.output,
    }
  }
  return { ok: true, upgradedTo: version, restartNeeded: true, output: outcome.output }
}
