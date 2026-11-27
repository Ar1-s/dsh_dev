import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SANDBOX = resolve(HERE, '..')
const read = (name) => readFile(join(SANDBOX, name), 'utf8')

test('the entrypoint validates every image bundle instead of hardcoded rows', async () => {
  const entrypoint = await read('entrypoint.sh')
  assert.doesNotMatch(entrypoint, /for row in sandbox-ui sandbox-host sandbox-worker/)
  assert.match(entrypoint, /dsh-sandbox-expected-plugins\.mjs/)
  assert.match(entrypoint, /plugin_count/)
  assert.match(entrypoint, /dump: \//)
  assert.ok(
    entrypoint.includes(`grep -qF -e "name: '$name'"`),
    'entrypoint must match a row name scalar, not any mention of the package',
  )
})

test('the image ships the T4 helpers and the upgrade fixture', async () => {
  const dockerfile = await read('Dockerfile')
  assert.match(
    dockerfile,
    /COPY deploy\/sandbox\/expected-plugins\.mjs \/usr\/local\/bin\/dsh-sandbox-expected-plugins\.mjs/,
  )
  assert.match(dockerfile, /COPY deploy\/sandbox\/seed-id\.sh \/usr\/local\/bin\/dsh-sandbox-seed-id/)
  assert.match(
    dockerfile,
    /chmod 0755 \/usr\/local\/bin\/dsh-sandbox-entrypoint \/usr\/local\/bin\/dsh-sandbox-seed-id/,
  )
  assert.match(dockerfile, /RUN \/usr\/local\/bin\/dsh-sandbox-seed-id/)
  assert.doesNotMatch(
    dockerfile,
    /COPY deploy\/sandbox\/fixtures\/sandbox-extra|dsh plugin --profile web add file:\/opt\/plugins\/sandbox-extra/,
  )

  const seed = await read('seed-id.sh')
  assert.match(seed, /sha256sum/)
  assert.match(seed, /profiles\/web/)
  assert.match(seed, /\.seed-id/)
  assert.match(seed, /plugin sources missing/)

  const upgrade = await read('Dockerfile.upgrade')
  assert.match(upgrade, /ARG BASE_IMAGE=dsh-sandbox:0\.2\.2-rc\.5/)
  assert.match(upgrade, /^FROM \$\{BASE_IMAGE\}$/m)
  assert.match(upgrade, /COPY deploy\/sandbox\/fixtures\/sandbox-extra \/opt\/plugins\/sandbox-extra/)
  assert.match(
    upgrade,
    /dsh plugin --profile web add file:\/opt\/plugins\/sandbox-extra --save-exact/,
  )
  assert.match(upgrade, /RUN \/usr\/local\/bin\/dsh-sandbox-seed-id/)
})

test('compose lets the lifecycle run a different image tag', async () => {
  const compose = await read('compose.yml')
  assert.match(compose, /image: dsh-sandbox:\$\{SANDBOX_IMAGE_TAG:-0\.2\.2-rc\.5\}/)
})

test('the lifecycle test covers all four T4 criteria with row endpoints only', async () => {
  const lifecycle = await read('lifecycle.mjs')
  for (const marker of [
    'restart',
    'seed changed',
    'preserved the existing cordis',
    'web.bak-',
    'sandbox-extra',
    'removed-row',
    'cordis.patch.yml',
  ]) {
    assert.ok(lifecycle.includes(marker), `lifecycle.mjs must cover ${marker}`)
  }

  assert.match(lifecycle, /\/api\/admin\/plugins/)
  assert.match(lifecycle, /\/toggle/)
  assert.doesNotMatch(
    lifecycle,
    /toggle-bundle|install-bundle|remove-bundle|setBundleEnabled|installBundle|removeBundle/i,
  )
})

test('the sandbox CLI exposes the lifecycle command', async () => {
  const cli = await read('sandbox.mjs')
  assert.match(cli, /case 'lifecycle':/)
  assert.match(cli, /lifecycle\.mjs/)
  assert.match(cli, /seed lifecycle check failed with exit code/)
  assert.doesNotMatch(cli, /process\.exitCode = result\.status/)
})

test('the lifecycle rotation phase checks token cutoff and audit continuity', async () => {
  const lifecycle = await read('lifecycle.mjs')
  for (const marker of [
    'phase 5/5',
    'token rotation',
    'INITIAL_TOKEN',
    'actorFingerprint(INITIAL_TOKEN)',
    'notEqual(actorB, actorA,',
    "adminToken = ''",
    '503',
  ]) {
    assert.ok(lifecycle.includes(marker), `lifecycle.mjs must cover ${marker}`)
  }
  assert.match(lifecycle, /phase 5\/5: token rotation fails closed/)
  assert.match(lifecycle, /audit records written before the recreate must survive unchanged/)
})

test('the verify command runs the offline suites before the clean-room checks', async () => {
  const cli = await read('sandbox.mjs')
  assert.match(cli, /case 'verify':\s+runOfflineTests\(\)\s+down\(\)/)
  assert.match(cli, /resolve\(HERE, 'test'\)/)
  assert.match(cli, /resolve\(REPO, 'plugins', 'dsh-plugin-admin', 'test'\)/)
  assert.match(cli, /\['--test', \.\.\.files\]/)
  assert.match(cli, /offline test suite failed with exit code/)
})
