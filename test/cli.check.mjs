import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { parseCliArgs, runCli } from '../lib/cli.js'

assert.deepEqual(
  parseCliArgs(['click', '--payload', '{"x":10,"y":20}', '--json']),
  {
    command: 'act',
    action: 'click',
    options: { json: true, probe: false, stdin: false, version: false, dryRun: false, agent: null, payloadText: '{"x":10,"y":20}' },
    extra: [],
  }
)

const calls = []
const fakeRuntime = {
  status: () => ({
    ok: true,
    name: 'win-pilot',
    version: '0.4.0',
    platform: 'win32',
    arch: 'x64',
    node: '22.12.0',
    daemon: { running: false, pid: null },
    providers: { desktop: 'windows-native', browser: 'cdp-session' },
  }),
  doctor: async ({ probe }) => ({
    ok: true,
    checks: [{ name: 'probe', required: false, ok: true, detail: String(probe) }],
  }),
  run: async request => {
    calls.push({ request })
    return { ok: true, request }
  },
  act: async (action, payload) => {
    calls.push({ action, payload })
    return { ok: true, action, payload }
  },
  taskDesktop: async command => { calls.push({ desktop:command }); return {ok:true,preview_only:command==='preview'} },
  waitForTaskDesktopClose: async () => {},
  close: () => {},
}

function capture() {
  let stdout = ''
  let stderr = ''
  return {
    io: {
      stdout: { write: value => { stdout += value } },
      stderr: { write: value => { stderr += value } },
      runtimeFactory: () => fakeRuntime,
    },
    stdout: () => stdout,
    stderr: () => stderr,
  }
}

{
  const out = capture()
  const code = await runCli(['desktop', '--preview', '--json'], out.io)
  assert.equal(code, 0)
  assert.deepEqual(calls.at(-1), {desktop:'preview'})
  assert.equal(JSON.parse(out.stdout()).preview_only,true)
}

{
  const out = capture()
  assert.equal(await runCli(['desktop','--login','--json'],out.io),0)
  assert.deepEqual(calls.at(-1),{desktop:'login'})
  const before=calls.length
  assert.equal(await runCli(['desktop','--preview','--login'],capture().io),2)
  assert.equal(calls.length,before,'conflicting login/preview must not reach the native boundary')
}

{
  const out = capture()
  const code = await runCli(['status', '--json'], out.io)
  assert.equal(code, 0)
  assert.equal(JSON.parse(out.stdout()).name, 'win-pilot')
}

{
  const out = capture()
  const code = await runCli(['some_future_action', '--payload', '{"free":true}', '--json'], out.io)
  assert.equal(code, 0)
  assert.deepEqual(calls.at(-1), { action: 'some_future_action', payload: { free: true } })
  assert.equal(JSON.parse(out.stdout()).action, 'some_future_action')
}

{
  const out = capture()
  out.io.stdin = Readable.from(['{"text":"hello"}'])
  const code = await runCli(['type_text', '--stdin', '--json'], out.io)
  assert.equal(code, 0)
  assert.deepEqual(calls.at(-1), { action: 'type_text', payload: { text: 'hello' } })
}

{
  const out = capture()
  out.io.stdin = Readable.from(['{"actions":[{"action":"wait","seconds":1}],"future_field":true}'])
  const code = await runCli(['request', '--stdin', '--json'], out.io)
  assert.equal(code, 0)
  assert.deepEqual(calls.at(-1), {
    request: { actions: [{ action: 'wait', seconds: 1 }], future_field: true },
  })
}

{
  const out = capture()
  const code = await runCli(['doctor', '--probe', '--json'], out.io)
  assert.equal(code, 0)
  const result = JSON.parse(out.stdout())
  assert.equal(result.checks[0].detail, 'true')
}

{
  const out = capture()
  const code = await runCli(['click', '--stdin', '--payload', '{}'], out.io)
  assert.equal(code, 2)
  assert.match(out.stderr(), /either --stdin or --payload/)
}

// `--payload -` is the shell-portable transport: the npm win-pilot.cmd shim is a
// batch file, so inline JSON that works in PowerShell arrives mangled there.
{
  const out = capture()
  out.io.stdin = Readable.from(['{"action":"list_windows"}'])
  const code = await runCli(['request', '--payload', '-', '--json'], out.io)
  assert.equal(code, 0, out.stderr())
  assert.deepEqual(calls.at(-1), { request: { action: 'list_windows' } })
}

{
  const out = capture()
  const code = await runCli(['request', '--payload', '{\\action\\\\list_windows}', '--json'], out.io)
  assert.equal(code, 2)
  assert.match(out.stderr(), /--payload -/, 'a shell-mangled payload must point at the stdin transport')
}

console.log('cli check PASSED')
