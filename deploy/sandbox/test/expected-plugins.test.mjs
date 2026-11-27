import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expectedPluginBundles } from '../expected-plugins.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = resolve(HERE, '..', 'expected-plugins.mjs')

const BUNDLE = { name: '@local/x', dsh: { bundle: { patch: './cordis.patch.yml' } } }

async function makeProfile(t, { dependencies, packages }) {
  const root = await mkdtemp(join(tmpdir(), 'expected-plugins-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'dsh-profile-web', private: true, dependencies }),
  )
  for (const [name, manifest] of Object.entries(packages)) {
    const dir = join(root, 'node_modules', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify(manifest))
  }
  return root
}

test('only local dependencies that declare a bundle patch are expected rows', async (t) => {
  const root = await makeProfile(t, {
    dependencies: {
      '@local/zeta': 'file:/opt/plugins/zeta',
      '@local/alpha': 'file:/opt/plugins/alpha',
      '@local/linked': 'link:/opt/plugins/linked',
      '@local/plain': 'file:/opt/plugins/plain',
      '@deepseek-ai/dsh-base': '^0.2.2',
    },
    packages: {
      '@local/zeta': BUNDLE,
      '@local/alpha': BUNDLE,
      '@local/linked': BUNDLE,
      '@local/plain': { name: '@local/plain' },
    },
  })

  assert.deepEqual(await expectedPluginBundles(root), ['@local/alpha', '@local/linked', '@local/zeta'])
})

test('a file dependency missing from node_modules fails with context', async (t) => {
  const root = await makeProfile(t, {
    dependencies: { '@local/gone': 'file:/opt/plugins/gone' },
    packages: {},
  })

  await assert.rejects(
    () => expectedPluginBundles(root),
    /installed plugin @local\/gone is missing .*@local[\/\\]gone[\/\\]package\.json/,
  )
})

test('the CLI prints one sorted bundle name per line', async (t) => {
  const root = await makeProfile(t, {
    dependencies: {
      '@local/zeta': 'file:/opt/plugins/zeta',
      '@local/alpha': 'file:/opt/plugins/alpha',
    },
    packages: { '@local/zeta': BUNDLE, '@local/alpha': BUNDLE },
  })

  const result = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '@local/alpha\n@local/zeta\n')
})

test('the CLI fails when the profile holds no image bundles', async (t) => {
  const root = await makeProfile(t, {
    dependencies: { '@local/plain': 'file:/opt/plugins/plain' },
    packages: { '@local/plain': { name: '@local/plain' } },
  })

  const result = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  assert.equal(result.status, 3)
  assert.match(result.stderr, /no image-installed plugin bundles/)
})
