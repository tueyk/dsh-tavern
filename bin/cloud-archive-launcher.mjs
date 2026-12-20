#!/usr/bin/env node

// Launch the cloud-archive helper outside the tavern server process tree so a
// Windows taskkill /T (or a desktop Job object) cannot kill it while it works.
import { spawn } from 'node:child_process'
import { launchWindowsUpdater } from './windows-update-launch.mjs'

const [command, ...args] = process.argv.slice(2)
if (!command) {
  process.stderr.write('missing background command\n')
  process.exit(2)
}

try {
  if (process.platform === 'win32') {
    process.stdout.write(launchWindowsUpdater(command, args) + '\n')
  } else {
    const child = spawn(command, args, { windowsHide: true, detached: true, stdio: 'ignore', env: process.env })
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.unref()
    process.stdout.write(String(child.pid) + '\n')
  }
} catch (error) {
  process.stderr.write(String(error?.message || error) + '\n')
  process.exitCode = 1
}
