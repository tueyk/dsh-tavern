import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createRootSet, decodeCordisPatch, decodeGeneratedText, decodeWorkspaceJson,
  encodeCordisPatch, encodeDshSegment, encodeGeneratedText, encodePathPrefix,
  encodeWorkspaceJson, materializeTokens, projectKey,
} from '../lib/bindings.mjs'
import { rewriteSessionLog, validateSessionLogBuffer } from '../lib/sessions.mjs'

const source = createRootSet({
  home: '/home/player',
  dshHome: '/srv/dsh-tavern',
  appRoot: '/srv/dsh-tavern/apps/dsh-tavern',
})
const target = createRootSet({
  home: '/data/user/0/io.github.flizzywine.dshtavern.bionic/files/t/home',
  dshHome: '/data/user/0/io.github.flizzywine.dshtavern.bionic/files/t/home/.dsh-tavern',
  appRoot: '/data/user/0/io.github.flizzywine.dshtavern.bionic/files/t/src',
})

test('DSH projectKey matches session folder naming', () => {
  assert.equal(projectKey('/home/player/Documents/deepseek-harness/default-workspace'), '--home-player-Documents-deepseek-harness-default-workspace--')
  assert.equal(projectKey('/srv/dsh-tavern/profile-data/tavern/data/resources'), '--srv-dsh-tavern-profile-data-tavern-data-resources--')
  assert.equal(projectKey('/a/b:c d'), '--a-b-c~0020d--')
  assert.equal(encodeDshSegment('session-3c378590-6666-4178-b3a5-0c5d3e9dc78e'), 'session-3c378590-6666-4178-b3a5-0c5d3e9dc78e')
})

test('root placeholders prefer longest root and round-trip to another device', () => {
  const plugin = '/srv/dsh-tavern/apps/dsh-tavern/tavern-plugin/lib/domain/user-plugins.js'
  assert.equal(encodePathPrefix(plugin, source), '${APP_ROOT}/tavern-plugin/lib/domain/user-plugins.js')
  assert.equal(materializeTokens(encodePathPrefix(plugin, source), target),
    '/data/user/0/io.github.flizzywine.dshtavern.bionic/files/t/src/tavern-plugin/lib/domain/user-plugins.js')
  const ws = '/srv/dsh-tavern/profile-data/tavern/data/resources'
  assert.equal(encodePathPrefix(ws, source), '${DSH_HOME}/profile-data/tavern/data/resources')
  assert.equal(encodePathPrefix('/home/player/Documents/x', source), '${HOME}/Documents/x')
  assert.equal(materializeTokens(encodePathPrefix('/home/player/Documents/x', source), target),
    '/data/user/0/io.github.flizzywine.dshtavern.bionic/files/t/home/Documents/x')
})

test('cordis plugin entry paths are normalized only on path/name value lines', () => {
  const yaml = [
    'plugins:',
    '  - id: image',
    '    name: /srv/dsh-tavern/profile-data/tavern/data/plugins/dsh-tavern-image/.tavern-entry.mjs',
    '    apiKeyEnv: OPENCODE_WEXIFE_API_KEY',
    '    note: "do not touch /home/player in user notes"',
    '',
  ].join('\n')
  const encoded = encodeCordisPatch(yaml, source)
  assert.match(encoded, /name: \$\{DSH_HOME\}\/profile-data\/tavern\/data\/plugins\/dsh-tavern-image\/\.tavern-entry\.mjs/)
  assert.match(encoded, /OPENCODE_WEXIFE_API_KEY/)
  assert.match(encoded, /do not touch \/home\/player in user notes/)
  assert.equal(decodeCordisPatch(encoded, target).includes('/data/user/0/io.github.flizzywine.dshtavern.bionic/files/t/home/.dsh-tavern/profile-data/tavern/data/plugins/dsh-tavern-image/.tavern-entry.mjs'), true)
})

test('workspace registry and generated plugin entries normalize and materialize', () => {
  const workspace = {
    global: { defaultWorkspaceId: 'w1' },
    tables: { workspaces: { w1: { path: '/home/player/Documents/deepseek-harness/default-workspace', sessionIds: ['s1'] } } },
    note: '/home/player should stay in arbitrary text',
  }
  const encoded = encodeWorkspaceJson(workspace, source)
  assert.equal(encoded.tables.workspaces.w1.path, '${HOME}/Documents/deepseek-harness/default-workspace')
  assert.equal(encoded.note, workspace.note)
  const decoded = decodeWorkspaceJson(encoded, target)
  assert.equal(decoded.tables.workspaces.w1.path, '/data/user/0/io.github.flizzywine.dshtavern.bionic/files/t/home/Documents/deepseek-harness/default-workspace')
  const entry = 'import { registerRunningUserPlugin } from "file:///srv/dsh-tavern/apps/dsh-tavern/tavern-plugin/lib/domain/user-plugins.js"\n'
  const normalized = encodeGeneratedText(entry, source)
  assert.match(normalized, /file:\/\/\$\{APP_ROOT\}\/tavern-plugin/)
  assert.match(decodeGeneratedText(normalized, target), /file:\/\/\/data\/user\/0\/io.github.flizzywine.dshtavern.bionic\/files\/t\/src\/tavern-plugin/)
})

test('Windows roots encode and round-trip to a POSIX device without losing separators', () => {
  const windows = createRootSet({
    home: 'C:\\Users\\tueyk',
    dshHome: 'C:\\Users\\tueyk\\.dsh-tavern',
    appRoot: 'C:\\Users\\tueyk\\.dsh-tavern\\apps\\dsh-tavern',
  })
  assert.equal(encodePathPrefix('c:\\users\\TUEYK\\.dsh-tavern\\profile-data\\tavern\\data\\x.json', windows),
    '${DSH_HOME}/profile-data/tavern/data/x.json')
  assert.equal(encodePathPrefix('C:\\Users\\tueyk\\.dsh-tavern\\apps\\dsh-tavern\\tavern-plugin\\lib\\index.js', windows),
    '${APP_ROOT}/tavern-plugin/lib/index.js')
  const workspace = {
    tables: { workspaces: { w1: { path: 'C:\\Users\\tueyk\\Documents\\deepseek-harness\\default-workspace' } } },
    note: 'C:\\Users\\tueyk stays in text',
  }
  const encoded = encodeWorkspaceJson(workspace, windows)
  assert.equal(encoded.tables.workspaces.w1.path, '${HOME}/Documents/deepseek-harness/default-workspace')
  assert.equal(encoded.note, workspace.note)
  assert.equal(decodeWorkspaceJson(encoded, target).tables.workspaces.w1.path,
    '/data/user/0/io.github.flizzywine.dshtavern.bionic/files/t/home/Documents/deepseek-harness/default-workspace')
  const yaml = 'plugins:\n  - name: "file:///C:/Users/tueyk/.dsh-tavern/profile-data/tavern/data/plugins/x/index.js"\n'
  const encodedYaml = encodeCordisPatch(yaml, windows)
  assert.match(encodedYaml, /name: "file:\/\/\/\$\{DSH_HOME\}\/profile-data\/tavern\/data\/plugins\/x\/index\.js"/)
  assert.match(decodeCordisPatch(encodedYaml, target), /name: "file:\/\/\/data\/user\/0\/io\.github\.flizzywine\.dshtavern\.bionic\/files\/t\/home\/\.dsh-tavern\/profile-data\/tavern\/data\/plugins\/x\/index\.js"/)
})

test('Windows session header cwd uses the same portable tokens and native target style', () => {
  const windows = createRootSet({
    home: 'C:\\Users\\tueyk',
    dshHome: 'C:\\Users\\tueyk\\.dsh-tavern',
    appRoot: 'C:\\Users\\tueyk\\.dsh-tavern\\apps\\dsh-tavern',
  })
  const header = JSON.stringify({ type: 'session', id: 'session-win', cwd: 'C:\\Users\\tueyk\\.dsh-tavern\\profile-data\\tavern\\data' }) + '\n' + '{"type":"message"}\n'
  const encoded = rewriteSessionLog(Buffer.from(header, 'utf8'), { zstd: false, mode: 'encode', rootSet: windows })
  const encodedText = encoded.toString('utf8')
  assert.match(encodedText, /"cwd":"\$\{DSH_HOME\}\/profile-data\/tavern\/data"/)
  assert.equal(validateSessionLogBuffer(encoded, { zstd: false }).cwd, '${DSH_HOME}/profile-data/tavern/data')
  const decodedTarget = createRootSet({
    home: '/home/phone',
    dshHome: '/home/phone/.dsh-tavern',
    appRoot: '/home/phone/apps/dsh-tavern',
  })
  const decoded = rewriteSessionLog(encoded, { zstd: false, mode: 'decode', rootSet: decodedTarget }).toString('utf8')
  assert.match(decoded, /"cwd":"\/home\/phone\/\.dsh-tavern\/profile-data\/tavern\/data"/)
  const windowsTarget = createRootSet({
    home: 'D:\\玩家',
    dshHome: 'D:\\玩家\\.dsh-tavern',
    appRoot: 'D:\\玩家\\.dsh-tavern\\apps\\dsh-tavern',
  })
  const decodedWindows = rewriteSessionLog(encoded, { zstd: false, mode: 'decode', rootSet: windowsTarget }).toString('utf8')
  assert.ok(decodedWindows.includes('"cwd":"D:\\\\玩家\\\\.dsh-tavern\\\\profile-data\\\\tavern\\\\data"'))
  assert.equal(projectKey('D:\\玩家\\.dsh-tavern\\profile-data\\tavern\\data'), '--D-~73A9~5BB6-.dsh-tavern-profile-data-tavern-data--')
})
