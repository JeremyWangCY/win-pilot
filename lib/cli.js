import { readFileSync } from 'node:fs'
import { createWinPilotRuntime } from './runtime.js'
import { installForAgent } from './agent-install.js'
import { runCliSession } from './cli-session.js'
import {
  getConfigSummary,
  getUserConfigPath,
  resetUserConfig,
  resolveSettingKey,
  setUserConfigValue,
  unsetUserConfigValue,
  WIN_PILOT_EDITABLE_SETTING_KEYS,
} from './settings.js'

const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version

const HELP = `Win-Pilot CLI

Usage:
  win-pilot --version
  win-pilot mcp
  win-pilot session
  win-pilot config [list | get <key> | set <key> <value> | unset <key> | reset | path] [--json]
  win-pilot install --agent <mcp|cli|codex|claude|qoder|pi|dsh> [--dry-run] [--json]
  win-pilot status [--json]
  win-pilot doctor [--probe] [--json]
  win-pilot desktop [--preview | --login] [--json]
  win-pilot request [--payload <json> | --payload - | --stdin] [--json]
  win-pilot act <action> [--payload <json> | --payload - | --stdin] [--json]
  win-pilot <action> [--payload <json> | --payload - | --stdin] [--json]

request passes a complete computer request through unchanged. The CLI intentionally does not whitelist actions.
Pass --payload - (or --stdin) and write the JSON to stdin when the shell mangles inline quotes;
the npm win-pilot.cmd shim is a batch file, so PowerShell single quotes do not survive there.
`

async function readAll(stream) {
  let text = ''
  for await (const chunk of stream) text += chunk
  return text
}

function parsePayload(text) {
  if (!text?.trim()) return {}
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    // Inline JSON through the npm .cmd shim is mangled by cmd.exe before it
    // reaches us. Say what to do instead of echoing the JSON parser's offset.
    const hint = /['"]/.test(text) || /^[\[{]?\s*\\/.test(text)
      ? ' The payload reached Win-Pilot already mangled by the shell; pass it as `--payload -` (stdin) or use --stdin.'
      : ''
    throw new Error(`payload is not valid JSON: ${error.message}.${hint}`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('payload must be a JSON object')
  }
  return value
}

export function parseCliArgs(argv) {
  const args = [...argv]
  const options = { json: false, probe: false, stdin: false, version: false, dryRun: false, agent: null, payloadText: null }
  const positionals = []
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === '--json') options.json = true
    else if (token === '--probe') options.probe = true
    else if (token === '--preview') options.preview = true
    else if (token === '--login') options.login = true
    else if (token === '--stdin') options.stdin = true
    else if (token === '--dry-run') options.dryRun = true
    else if (token === '--agent') {
      if (i + 1 >= args.length) throw new Error('--agent requires a value')
      options.agent = args[++i]
    }
    else if (token === '--help' || token === '-h') options.help = true
    else if (token === '--version' || token === '-v') options.version = true
    else if (token === '--payload') {
      if (i + 1 >= args.length) throw new Error('--payload requires JSON')
      options.payloadText = args[++i]
    } else positionals.push(token)
  }

  if (options.version) return { command: 'version', options }
  if (options.help || positionals.length === 0) return { command: 'help', options }
  const first = positionals.shift()
  if (['status', 'doctor', 'install', 'desktop', 'session', 'config'].includes(first)) return { command: first, options, extra: positionals }
  if (first === 'request' || first === 'raw') return { command: 'request', options, extra: positionals }
  if (first === 'act') {
    const action = positionals.shift()
    if (!action) throw new Error('act requires an action name')
    return { command: 'act', action, options, extra: positionals }
  }
  return { command: 'act', action: first, options, extra: positionals }
}

function humanStatus(value) {
  const lines = [
    `Win-Pilot ${value.version}`,
    `Platform: ${value.platform}/${value.arch}`,
    `Node: ${value.node}`,
    `Desktop: ${value.providers.desktop}${value.desktop_environment ? ` (${value.desktop_environment})` : ''}`,
    `Browser: ${value.providers.browser}${value.browser_control ? ` (${value.browser_control})` : ''}`,
    `Daemon: ${value.daemon.running ? `running (pid ${value.daemon.pid})` : 'idle'}`,
  ]
  return lines.join('\n')
}

function humanConfigList(summary) {
  const lines = [`Config: ${summary.path}${summary.exists ? '' : ' (not created yet)'}`]
  if (summary.error) lines.push(`Warning: ${summary.error}`)
  const width = Math.max(...summary.fields.map(field => field.key.length))
  for (const field of summary.fields) {
    const val = String(field.value).padEnd(8)
    const meta = field.source === 'config'
      ? `(config, default: ${field.default})`
      : `(${field.source})`
    const choices = field.values ? `  [${field.values.join(' | ')}]` : ''
    lines.push(`  ${field.key.padEnd(width)}  = ${val} ${meta}${choices}`)
  }
  return lines.join('\n')
}

function runConfigCommand(extra, options, io) {
  const [sub = 'list', ...rest] = extra || []
  const configOptions = io.configPath ? { configPath: io.configPath } : {}
  if (sub === 'list' || sub === 'show') {
    if (rest.length) throw new Error(`unexpected arguments: ${rest.join(' ')}`)
    const summary = getConfigSummary(configOptions)
    writeValue(io, { ok: true, ...summary }, options.json, () => humanConfigList(summary))
    return 0
  }
  if (sub === 'path') {
    if (rest.length) throw new Error(`unexpected arguments: ${rest.join(' ')}`)
    const filePath = io.configPath || getUserConfigPath()
    writeValue(io, { ok: true, path: filePath }, options.json, () => filePath)
    return 0
  }
  if (sub === 'get') {
    if (rest.length !== 1) throw new Error('config get requires <key>')
    const canonical = resolveSettingKey(rest[0])
    if (!canonical) throw new Error(`unknown setting "${rest[0]}". Valid keys: ${WIN_PILOT_EDITABLE_SETTING_KEYS.join(', ')}`)
    const summary = getConfigSummary(configOptions)
    const field = summary.fields.find(item => item.key === canonical)
    writeValue(io, { ok: true, path: summary.path, ...field }, options.json, () => String(field.value))
    return 0
  }
  if (sub === 'set') {
    if (rest.length !== 2) throw new Error('config set requires <key> <value>')
    const result = setUserConfigValue(rest[0], rest[1], configOptions)
    writeValue(io, { ok: true, ...result }, options.json, () => `${result.key} = ${result.value} (saved to ${result.path})`)
    return 0
  }
  if (sub === 'unset') {
    if (rest.length !== 1) throw new Error('config unset requires <key>')
    const result = unsetUserConfigValue(rest[0], configOptions)
    writeValue(io, { ok: true, ...result }, options.json, () => `${result.key} = ${result.value} (reset to default)`)
    return 0
  }
  if (sub === 'reset') {
    if (rest.length) throw new Error(`unexpected arguments: ${rest.join(' ')}`)
    const result = resetUserConfig(configOptions)
    writeValue(io, { ok: true, ...result }, options.json, () => `Reset all Win-Pilot settings to defaults (${result.path})`)
    return 0
  }
  throw new Error(`unknown config subcommand "${sub}". Use: list, get, set, unset, reset, path`)
}

function humanDoctor(value) {
  const lines = value.checks.map(check => {
    const mark = check.ok ? 'OK' : (check.required ? 'FAIL' : 'OPTIONAL')
    return `${mark.padEnd(8)} ${check.name}: ${check.detail}`
  })
  lines.push(value.ok ? 'Win-Pilot is ready.' : 'Win-Pilot has required checks that failed.')
  return lines.join('\n')
}

function writeValue(io, value, json, humanFormatter) {
  const text = json
    ? JSON.stringify(value)
    : humanFormatter ? humanFormatter(value) : JSON.stringify(value, null, 2)
  io.stdout.write(text + '\n')
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout
  const stderr = io.stderr || process.stderr
  const stdin = io.stdin || process.stdin
  // The runtime is created on first use so pure informational commands
  // (--version, --help) never spawn the helper daemon or touch the desktop.
  let runtime = null
  const getRuntime = () => (runtime ||= (io.runtimeFactory || createWinPilotRuntime)({ signal: io.signal }))
  try {
    const parsed = parseCliArgs(argv)
    if (parsed.command === 'version') {
      stdout.write(PACKAGE_VERSION + '\n')
      return 0
    }
    if (parsed.command === 'help') {
      stdout.write(HELP)
      return 0
    }
    if (parsed.command === 'config') {
      return runConfigCommand(parsed.extra, parsed.options, { stdout, configPath: io.configPath })
    }
    if (parsed.extra?.length) throw new Error(`unexpected arguments: ${parsed.extra.join(' ')}`)

    if (parsed.command === 'install') {
      if (!parsed.options.agent) throw new Error('install requires --agent')
      const value = installForAgent(parsed.options.agent, { dryRun: parsed.options.dryRun })
      writeValue({ stdout }, value, parsed.options.json)
      return 0
    }
    if (parsed.command === 'status') {
      const active = getRuntime()
      writeValue({ stdout }, await (active.inspect ? active.inspect() : active.status()), parsed.options.json, humanStatus)
      return 0
    }
    if (parsed.command === 'session') return await runCliSession({ stdin, stdout, stderr, runtime:getRuntime(), signal:io.signal })
    if (parsed.command === 'doctor') {
      const value = await getRuntime().doctor({ probe: parsed.options.probe })
      writeValue({ stdout }, value, parsed.options.json, humanDoctor)
      return value.ok ? 0 : 1
    }
    if (parsed.command === 'desktop') {
      if(parsed.options.preview&&parsed.options.login)throw new Error('--preview and --login cannot be combined')
      const value = await getRuntime().taskDesktop(parsed.options.preview ? 'preview' : parsed.options.login ? 'login' : 'open')
      writeValue({ stdout }, value, parsed.options.json)
      if (value?.ok !== false) await getRuntime().waitForTaskDesktopClose({ signal:io.signal })
      return value?.ok === false ? 1 : 0
    }

    if (parsed.options.stdin && parsed.options.payloadText !== null) {
      throw new Error('use either --stdin or --payload, not both')
    }
    let payloadText = parsed.options.payloadText
    // `--payload -` reads the JSON body from stdin, the portable way to pass a
    // payload through a Windows shell. The npm `win-pilot.cmd` shim is a batch
    // file, so single quotes are literal there and any embedded double quote is
    // re-parsed by cmd.exe: inline JSON that works in PowerShell fails there.
    if (payloadText === '-') payloadText = await readAll(stdin)
    if (parsed.options.stdin) payloadText = await readAll(stdin)
    if (parsed.command === 'request' && payloadText === null) {
      throw new Error('request requires --payload or --stdin')
    }
    const payload = parsePayload(payloadText)
    const value = parsed.command === 'request'
      ? await getRuntime().run(payload)
      : await getRuntime().act(parsed.action, payload)
    writeValue({ stdout }, value, parsed.options.json)
    return value?.ok === false ? 1 : 0
  } catch (error) {
    stderr.write(`win-pilot: ${error.message}\n`)
    return 2
  } finally {
    await runtime?.close?.()
  }
}
