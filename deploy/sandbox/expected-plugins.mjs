#!/usr/bin/env node
/**
 * T4 seed lifecycle helper: list the plugin bundles this image installed into a
 * DSH profile.
 *
 * The entrypoint asserts that every image-installed bundle still has a row in
 * `dsh --dump-config` before it starts DSH. Deriving that list from the profile
 * instead of hardcoding fixture names keeps the check honest across image
 * upgrades: adding a bundle to the seed makes it expected automatically, while a
 * removed bundle stops being asserted (the seed stays the source of truth).
 *
 * A bundle here means a `file:`/`link:` dependency (the only way the image
 * installs plugins at build time) whose package declares `dsh.bundle.patch`.
 * Registry dependencies are DSH's own dependencies, not image plugins.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const LOCAL_SPEC = /^(file|link):/

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

/**
 * Return the sorted package names of the image-installed plugin bundles.
 *
 * @param {string} profileDir DSH profile directory, e.g. /opt/dsh-seed/profiles/web
 * @returns {Promise<string[]>}
 */
export async function expectedPluginBundles(profileDir) {
  const manifest = await readJson(join(profileDir, 'package.json'))
  const dependencies = manifest?.dependencies ?? {}
  const names = []
  for (const [name, spec] of Object.entries(dependencies)) {
    if (!LOCAL_SPEC.test(String(spec))) continue
    const packagePath = join(profileDir, 'node_modules', name, 'package.json')
    let pkg
    try {
      pkg = await readJson(packagePath)
    } catch (error) {
      throw new Error(`installed plugin ${name} is missing ${packagePath}: ${error.message}`)
    }
    if (typeof pkg?.dsh?.bundle?.patch === 'string' && pkg.dsh.bundle.patch !== '') {
      names.push(name)
    }
  }
  return names.sort()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const profileDir = process.argv[2]
  if (!profileDir) {
    console.error('usage: node expected-plugins.mjs <profile-dir>')
    process.exit(2)
  }
  try {
    const names = await expectedPluginBundles(profileDir)
    if (names.length === 0) {
      console.error(`expected-plugins: no image-installed plugin bundles in ${profileDir}`)
      process.exit(3)
    }
    process.stdout.write(`${names.join('\n')}\n`)
  } catch (error) {
    console.error(`expected-plugins: ${error.message}`)
    process.exit(1)
  }
}
