#!/usr/bin/env node
// Exercise the installed official host's evaluator; never grant version exemptions.
import assert from 'node:assert/strict'
import { readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const cli = process.argv[2] ?? process.env.DSH_TEST_CLI
assert.ok(cli, 'Pass the exact installed DSH CLI path')
const hostRequire = createRequire(await realpath(cli))
const { evaluatePluginCompatibility } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-app-boot')).href)
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const verified = Object.entries(manifest.dsh.compatibility.dshReleases)
  .filter(([, status]) => status === 'compatible').map(([version]) => version)
for (const version of [...verified, '0.3.0-rc.5', '0.3.0', '0.3.1', '0.4.0-alpha.1', '1.0.0']) {
  assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version)
}
const old = evaluatePluginCompatibility(manifest, {}, '0.1.0-rc.5')
assert.ok(old && !old.exempted)
console.log('Official DSH evaluator accepts verified and future versions and enforces the minimum')
