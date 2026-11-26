import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

// One entry point for every check, so CI and a human run the same thing.
// `pathToFileURL` keeps this working on Windows, where a bare `C:\...` path is
// not a legal module specifier.
const here = new URL('.', import.meta.url)
const files = readdirSync(fileURLToPath(here))
  .filter(name => name.endsWith('.mjs') && name !== 'all.mjs')
  .sort()
assert.ok(files.length > 0, 'no check files found')

for (const file of files) {
  process.stdout.write(`— ${file}\n`)
  await import(pathToFileURL(fileURLToPath(new URL(file, here))).href)
}

process.stdout.write(`\n${files.length} check files passed\n`)
