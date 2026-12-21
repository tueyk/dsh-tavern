// Run all tests in one process without node:test's child-process test runner.
// (The sandbox blocks child-process spawn/pipe; package "test" still uses node --test on normal hosts.)
import './bindings.test.mjs'
import './sessions.test.mjs'
import './cli.test.mjs'
import './chunker.test.mjs'
import './crypto.test.mjs'
import './manifest.test.mjs'
import './scope.test.mjs'
import './upload.test.mjs'
import './restore.test.mjs'
import './restore-flow.test.mjs'
