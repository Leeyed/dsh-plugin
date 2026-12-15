import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { resolveCliCommand } from '../../engines/cli-process.mjs'

export async function writeCli(directory: string, name: string, source: string, extension = 'cjs') {
  const windows = process.platform === 'win32'
  const executable = join(directory, windows ? name + '.cmd' : name)
  const script = name + '.' + extension
  await writeFile(join(directory, script), source)
  if (windows) {
    await writeFile(executable, `@echo off\r\n@"${process.execPath}" "%~dp0${script}" %*\r\n`)
    assert.equal(resolveCliCommand(name, {PATH: directory}).resolvedPath, executable)
  } else {
    await writeFile(executable, `#!/bin/sh\nexec "${process.execPath}" "$0.${extension}" "$@"\n`, { mode: 0o700 })
  }
  return executable
}

export function fixtureEnv(directory: string): NodeJS.ProcessEnv {
  return {
    HOME: directory, USERPROFILE: directory, DSH_HOME: directory,
    TMP: directory, TEMP: directory, TMPDIR: directory,
    PATH: [directory, dirname(process.execPath)].join(delimiter),
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
  }
}

export async function agyFixtureEnv(directory: string, source: string) {
  await writeCli(directory, 'agy', source)
  return fixtureEnv(directory)
}
