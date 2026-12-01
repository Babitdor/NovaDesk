// A scripted stand-in for the Rust side. It speaks the same IPC the app does
// (commands in, a Channel of AgentEvents out) so the real React tree runs
// unmodified. Everything a test needs to assert on is on `window.__fake`.
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'

const ROOT = ['B:', 'fake', 'project'].join(String.fromCharCode(92)) // B:\fake\project
const SETTINGS_KEY = 'nova.desktop.settings.v1'

// `?fresh` starts from nothing, so a run never inherits the last one's tasks.
if (location.search.includes('fresh')) { localStorage.removeItem('nova.chats.v1'); localStorage.removeItem(SETTINGS_KEY) }

// A trusted, restored workspace: the app opens straight onto a usable composer.
if (!localStorage.getItem(SETTINGS_KEY)) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ trustedWorkspaces: [ROOT] }))
}
localStorage.setItem('nova.desktop.workspace', ROOT)
globalThis.isTauri = true
mockWindows('main')

const fake = {
  calls: [],
  turns: [],
  listeners: { listen: {}, unlisten: 0 },
  // How the next turn behaves. Tests set this before sending.
  plan: { reply: 'All done.', deltaMs: 5, approval: false, hold: false },
  cancelled: new Set(),
}
window.__fake = fake
/// Delivers an event to the page as Rust's emit would, e.g. a tool call:
/// `__fake.emit('nova:tool-call', { id, name, args })`.
fake.emit = (event, payload) => {
  for (const handler of fake.handlers?.[event] ?? []) window.__TAURI_INTERNALS__.runCallback(handler, { event, id: 0, payload })
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const resolvers = new Map()

async function runTurn(args) {
  const { turnId, onEvent } = args
  const plan = { ...fake.plan }
  let index = 0
  const send = (message) => window.__TAURI_INTERNALS__.runCallback(onEvent.id, { index: index++, message })
  send({ type: 'turnStarted' })
  send({ type: 'session', id: 'session-' + fake.turns.length })
  if (plan.approval) {
    send({ type: 'approvalRequired', interruptId: 'i1', kind: 'tool', payload: { name: 'bash', input: 'npm test' } })
    const approved = await new Promise((resolve) => resolvers.set(turnId + ':i1', resolve))
    send({ type: 'approvalResolved', interruptId: 'i1' })
    if (!approved) { send({ type: 'turnFinished', reason: 'cancelled' }); return }
  }
  // Extra events (subagents, tool calls) a test scripts ahead of the reply.
  for (const event of plan.events ?? []) { send(event); await wait(plan.deltaMs) }
  // A test can script the reply per prompt: `window.__fake.respond = (prompt) => '...'`.
  const reply = typeof fake.respond === 'function' ? String(fake.respond(args.prompt) ?? '') : plan.reply
  for (const word of reply.split(/(?<= )/)) {
    if (fake.cancelled.has(turnId)) { send({ type: 'turnFinished', reason: 'cancelled' }); return }
    send({ type: 'messageDelta', text: word })
    await wait(plan.deltaMs)
  }
  while (plan.hold && !fake.cancelled.has(turnId)) await wait(20)
  if (fake.cancelled.has(turnId)) { send({ type: 'turnFinished', reason: 'cancelled' }); return }
  send({ type: 'usage', input: 10, output: reply.length })
  send({ type: 'turnFinished', reason: 'completed' })
}

mockIPC(async (cmd, args = {}) => {
  // Events are answered here, not by the library's built-in mock, so a test can
  // count how often the app subscribes and unsubscribes.
  if (cmd === 'plugin:event|listen') {
    fake.listeners.listen[args.event] = (fake.listeners.listen[args.event] ?? 0) + 1
    ;((fake.handlers ??= {})[args.event] ??= []).push(args.handler)
    return args.handler
  }
  if (cmd === 'plugin:event|unlisten') { fake.listeners.unlisten++; return null }
  if (cmd.startsWith('plugin:')) return null
  fake.calls.push({ cmd, args: JSON.parse(JSON.stringify(args, (key, value) => key === 'onEvent' ? '[channel]' : value)) })
  switch (cmd) {
    case 'set_workspace': return { root: args.path, name: 'project' }
    case 'start_turn':
      fake.turns.push({ prompt: args.prompt, backend: args.backend, turnId: args.turnId })
      await runTurn(args)
      return null
    case 'cancel_turn': fake.cancelled.add(args.turnId); return true
    case 'respond_approval': resolvers.get(args.turnId + ':' + args.interruptId)?.(args.reply.approve !== false); return null
    case 'agent_status': return []
    case 'agent_capabilities': return fake.capabilities ?? {}
    case 'steer_turn': (fake.steered ??= []).push(args.text); return null
    case 'queue_message': (fake.queued ??= []).push(args.text); return { queued: true }
    case 'harness_usage': return fake.usage ?? { days: args.days, generatedAt: 0, harnesses: [] }
    case 'novaconnect_status': case 'novaconnect_set_enabled': case 'novaconnect_pair':
    case 'novaconnect_cancel_pairing': case 'novaconnect_forget':
      return fake.novaconnect ?? { enabled: false, listening: false, port: null, addresses: [], pairingCode: null,
        pairingExpiresAt: null, devices: [], linkedTask: null, error: null }
    case 'crash_reports': return []
    case 'list_dir': return []
    default: return null
  }
})

await import('/src/main.tsx')
