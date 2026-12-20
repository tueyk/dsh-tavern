#!/usr/bin/env node
import { runEngineCli } from '../lib/cli.mjs'

const code = await runEngineCli({ input: process.stdin, output: process.stdout })
process.exitCode = code
