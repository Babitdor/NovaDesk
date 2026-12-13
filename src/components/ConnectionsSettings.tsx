import { invoke } from '@tauri-apps/api/core'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'

import { addMcpServer, errorText } from '../lib/ipc'
import { AGENTS, type AgentId } from '../lib/settings'
import {
  mcpServers, mobileLink, mobileStart, mobileStop, pairingQr, registerCommandCodeTools, relayPair, relayRevoke,
  relayStart, relayStatus, relayStop, toolsCatalog, type McpDiscovery, type RelayStatus,
} from '../lib/tools'
import { ActionButton, Group } from './SettingsRows'
import { NovaConnectSettings } from './NovaConnect'

const TABS = ['MCP servers', 'NovaConnect', 'Bot apps'] as const

export function ConnectionsSettings({ workspaceReady }: { workspaceReady: boolean }) {
  const [tab, setTab] = useState<typeof TABS[number]>('MCP servers')
  const [selected, select] = useState<AgentId>('nova')
  const [inventory, setInventory] = useState<McpDiscovery | null>(null)
  const [listed, setListed] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState('')
  const request = useRef(0)
  const id = useId()

  async function refresh() {
    const current = ++request.current
    setLoading(true)
    const [servers, catalog] = await Promise.allSettled([mcpServers(), toolsCatalog()])
    if (request.current !== current) return
    if (servers.status === 'fulfilled') setInventory(servers.value)
    else setStatus(errorText(servers.reason))
    if (catalog.status === 'fulfilled') setListed(catalog.value.listedTools ?? [])
    setLoading(false)
  }

  useEffect(() => {
    const pending = setTimeout(() => void refresh(), 0)
    return () => {
      clearTimeout(pending)
      request.current += 1
    }
  }, [])

  async function save(action: () => Promise<void>, message: string) {
    setSaving(true)
    setStatus('')
    try {
      await action()
      setStatus(message)
      await refresh()
    } catch (err) { setStatus(errorText(err)) }
    finally { setSaving(false) }
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!workspaceReady || saving) return
    const form = event.currentTarget
    const fields = new FormData(form)
    void save(async () => {
      await addMcpServer(String(fields.get('name')).trim(), String(fields.get('endpoint')).trim())
      form.reset()
    }, 'Server saved. New Nova sessions load the updated configuration.')
  }

  const harness = AGENTS[selected].name
  const servers = inventory?.servers.filter((server) => server.harnessId === selected) ?? []
  const registered = servers.some((server) => server.name === 'nova-desktop')

  return <>
    <nav className="settings-tabs" aria-label="Connection settings">
      {TABS.map((item) => <button key={item} type="button" aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</button>)}
    </nav>
    {tab === 'Bot apps' && <ComposioSettings />}
    {tab === 'NovaConnect' && <NovaConnectTab />}
    {tab === 'MCP servers' && <>
    <Group title="MCP servers">
      <div className="settings-row">
        <label htmlFor={id + '-harness'}>Harness</label>
        <select id={id + '-harness'} value={selected} disabled={saving} onChange={(event) => {
          select(event.target.value as AgentId)
          setStatus('')
        }}>
          {Object.entries(AGENTS).map(([id, agent]) => <option key={id} value={id}>{agent.name}</option>)}
        </select>
        <ActionButton icon="refresh" type="button" disabled={loading || saving} onClick={() => { setStatus(''); void refresh() }}>
          {loading ? 'Checking…' : 'Refresh'}
        </ActionButton>
      </div>
      {listed.includes(selected) && <p className="settings-help">{harness} listed Nova Desktop tools this launch.</p>}
      {servers.map((server, index) => <div className="settings-row" key={server.name + ':' + index}>
        <span><strong>{server.name}</strong><small>{server.detail}</small></span>
      </div>)}
      <p className="settings-help" role="status">
        {loading ? `Checking ${harness}…`
          : inventory?.timedOut.includes(harness) ? `${harness} timed out while listing servers.`
            : inventory?.unsupported.includes(harness) ? `${harness} could not list its configured servers.`
              : inventory && !servers.length ? `${harness} reported no configured servers.` : ''}
      </p>
    </Group>
    {selected === 'nova' && <Group title="Add a Nova MCP server">
      <p className="settings-help">{workspaceReady
        ? 'Add an HTTP or HTTPS server to your Nova CLI profile.'
        : 'Open a workspace to add a server.'}</p>
      <form className="settings-convert" aria-label="Add a Nova MCP server" onSubmit={add}>
        <label htmlFor={id + '-name'}>Server name
          <input id={id + '-name'} name="name" required maxLength={64} pattern={'[A-Za-z0-9][A-Za-z0-9_\\-]*'}
            title="Start with a letter or number. Use letters, numbers, hyphens, or underscores."
            disabled={!workspaceReady || saving} />
        </label>
        <label htmlFor={id + '-endpoint'}>HTTP endpoint
          <input id={id + '-endpoint'} name="endpoint" type="url" pattern="https?://.+" required
            placeholder="https://server.example/mcp" maxLength={2048} disabled={!workspaceReady || saving} />
        </label>
        <div className="settings-action"><ActionButton icon="plus" type="submit" disabled={!workspaceReady || saving}>
          {saving ? 'Saving…' : 'Add server'}
        </ActionButton></div>
      </form>
    </Group>}
    {selected === 'commandcode' && <Group title="Nova Desktop tools">
      <p className="settings-help">{workspaceReady
        ? 'Register the shim in CommandCode’s private configuration for this project.'
        : 'Open a workspace to register the shim.'}</p>
      <div className="settings-action"><ActionButton icon={registered ? 'check' : 'plus'} type="button"
        disabled={!workspaceReady || loading || saving || registered} onClick={() => {
          void save(registerCommandCodeTools, 'Registered for this project. Start a CommandCode turn to check the connection.')
        }}>{registered ? 'Registered' : saving ? 'Registering…' : 'Register for this project'}</ActionButton></div>
    </Group>}
    {selected === 'hermes' && <Group title="Hermes configuration">
      <p className="settings-help">Manage servers in your Hermes profile with <code>hermes mcp</code>.</p>
    </Group>}
    </>}
    <p className="settings-status" role="status">{status}</p>
  </>
}

/// Every way to reach this computer from the NovaConnect app, together: through a relay
/// from anywhere, directly on this network, and the older code-paired link to one task.
function NovaConnectTab() {
  return <>
    <RelaySettings />
    <PhoneSettings />
    <NovaConnectSettings />
  </>
}

/// A pairing link as a QR code for the NovaConnect app's scanner (or the phone's camera).
function PairingCode({ link }: { link: string }) {
  const [svg, setSvg] = useState('')
  useEffect(() => { void pairingQr(link).then(setSvg).catch(() => setSvg('')) }, [link])
  if (!svg) return null
  return <img className="settings-qr" alt="Pairing QR code. Scan it with the NovaConnect app."
    width={240} height={240} style={{ background: '#fff', padding: 8, imageRendering: 'pixelated' }}
    src={'data:image/svg+xml;utf8,' + encodeURIComponent(svg)} />
}

/// NovaConnect from anywhere: through the user's relay, end to end encrypted,
/// with paired phones listed (and revocable) here.
function RelaySettings() {
  const id = useId()
  const [status, setStatus] = useState<RelayStatus | null>(null)
  const [relay, setRelay] = useState('')
  const [link, setLink] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')

  useEffect(() => {
    let live = true
    const load = () => relayStatus().then((next) => {
      if (!live) return
      setStatus(next)
      setRelay((current) => current || next.relay || '')
    }).catch(() => {})
    void load()
    const timer = window.setInterval(load, 3000)
    return () => { live = false; window.clearInterval(timer) }
  }, [])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setNote('')
    try { await action(); setStatus(await relayStatus()) } catch (err) { setNote(errorText(err)) } finally { setBusy(false) }
  }

  const running = !!status?.running
  return <Group title="From anywhere (relay)">
    <p className="settings-help">Use NovaConnect on any Wi-Fi or mobile data, with no VPN and no open ports here.
      Messages are end-to-end encrypted; your relay only forwards them. Deploy the free Cloudflare relay
      (NovaConnect <code>docs/relay.md</code>) and enter its address.</p>
    <form className="settings-convert" aria-label="Connect to a NovaConnect relay" onSubmit={(event) => {
      event.preventDefault()
      void run(async () => { setLink(await relayStart(relay)); setNote('Connected. Scan the code with NovaConnect; you will be asked here before a phone is paired.') })
    }}>
      <label htmlFor={id + '-relay'}>Relay address
        <input id={id + '-relay'} type="url" required pattern="https?://.+" placeholder="https://novaconnect-relay.you.workers.dev"
          value={relay} onChange={(event) => setRelay(event.target.value)} maxLength={512} disabled={busy} />
      </label>
      <div className="settings-action">
        <ActionButton icon={running ? 'refresh' : 'play'} type="submit" disabled={busy || !relay.trim()}>
          {busy ? 'Connecting…' : running ? 'Reconnect' : 'Connect'}</ActionButton>
        {running && <>
          <ActionButton icon="plus" type="button" disabled={busy}
            onClick={() => void run(async () => { setLink(await relayPair()); setNote('New single-use code. It expires in 5 minutes.') })}>
            New pairing code</ActionButton>
          <ActionButton icon="stop" type="button" disabled={busy}
            onClick={() => void run(async () => { await relayStop(); setLink(null); setNote('Disconnected from the relay.') })}>
            Disconnect</ActionButton>
        </>}
      </div>
    </form>
    {status && <p className="settings-help" role="status">
      {status.connected ? 'Connected to ' + status.relay : running ? 'Reconnecting… ' + (status.error ?? '') : status.error ?? 'Not connected.'}
    </p>}
    {link && running && <div className="settings-row">
      <span><strong>Scan with NovaConnect</strong>
        <small>Works once and expires in 5 minutes. You will confirm the phone's code here.</small></span>
      <PairingCode link={link} />
    </div>}
    {(status?.devices ?? []).map((device) => <div className="settings-row" key={device.id}>
      <span><strong>{device.name}</strong>
        <small>{device.platform || 'phone'} · {device.online ? 'online' : 'offline'} · {device.id.slice(0, 8)}</small></span>
      <ActionButton icon="trash" type="button" disabled={busy}
        onClick={() => void run(async () => { await relayRevoke(device.id); setNote(device.name + ' can no longer reach this computer.') })}>
        Revoke</ActionButton>
    </div>)}
    <p className="settings-status" role="status">{note}</p>
  </Group>
}

/// NovaConnect: drive tasks from a phone on the same network.
function PhoneSettings() {
  const [link, setLink] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')

  useEffect(() => { void mobileLink().then(setLink).catch(() => {}) }, [])

  async function run(action: () => Promise<string | null>, message: string) {
    setBusy(true)
    setNote('')
    try {
      setLink(await action())
      setNote(message)
    } catch (err) { setNote(errorText(err)) }
    finally { setBusy(false) }
  }

  return <Group title="This network only">
    <p className="settings-help">Scan the code with NovaConnect on a phone on the same Wi-Fi to read and send to tasks.
      Plain HTTP: anyone with the link can start turns here, so use it on networks you trust.</p>
    {link && <div className="settings-row">
      <span><strong>Pairing link</strong><small><code>{link}</code></small></span>
      <PairingCode link={link} />
      <ActionButton icon="copy" type="button" onClick={() => {
        void navigator.clipboard.writeText(link).then(() => setNote('Copied. Send it to your phone.'), (err) => setNote(errorText(err)))
      }}>Copy</ActionButton>
    </div>}
    <div className="settings-action">
      {link
        ? <>
          <ActionButton icon="refresh" type="button" disabled={busy}
            onClick={() => void run(() => mobileStart(true), 'New code issued. Previously paired phones are signed out.')}>
            New code</ActionButton>
          <ActionButton icon="close" type="button" disabled={busy}
            onClick={() => void run(async () => { await mobileStop(); return null }, 'Phone access stopped.')}>
            Stop</ActionButton>
        </>
        : <ActionButton icon="plus" type="button" disabled={busy}
          onClick={() => void run(() => mobileStart(false), 'Listening on your local network.')}>
          {busy ? 'Starting…' : 'Allow phone access'}</ActionButton>}
    </div>
    <p className="settings-status" role="status">{note}</p>
  </Group>
}

/// The Composio key behind the Bots' connected apps. Rust checks it with
/// Composio before keeping it, so a typo never replaces a working key.
function ComposioSettings() {
  const [configured, setConfigured] = useState<boolean | null>(null)
  const [key, setKey] = useState('')
  const [status, setStatus] = useState('')
  const refresh = () => invoke<{ configured: boolean }>('composio_status')
    .then((value) => setConfigured(value.configured)).catch((error) => { setConfigured(false); setStatus(errorText(error)) })
  useEffect(() => { void refresh() }, [])
  const save = (next: string | null) => {
    setStatus('Checking…')
    invoke('composio_set_key', { key: next })
      .then(() => { setKey(''); setStatus(next ? 'Saved.' : 'Removed.'); return refresh() })
      .catch((error) => setStatus(errorText(error)))
  }
  return <Group title="Connected apps for Bots (Composio)">
    <p className="settings-help">Bots use Gmail, Calendar, Slack, GitHub and many more apps through Composio.
      Every app action asks you first unless you allow it. The key is checked with Composio before it is kept.</p>
    <div className="settings-row">
      <span><strong>API key</strong>
        <small>{configured === null ? 'Checking…' : configured ? 'Set. Connect apps from a bot’s Apps tab.' : 'Not set. Bots work without it, minus connected apps.'}</small></span>
      {configured && <ActionButton icon="trash" type="button" onClick={() => save(null)}>Remove key</ActionButton>}
    </div>
    <form className="settings-convert" aria-label="Composio API key" onSubmit={(event) => { event.preventDefault(); if (key.trim()) save(key.trim()) }}>
      <label>{configured ? 'Replace the key' : 'Composio API key'}
        <input type="password" value={key} autoComplete="off" placeholder="ak_…" onChange={(event) => setKey(event.target.value)} />
      </label>
      <div className="settings-action">
        <ActionButton icon="save" type="submit" disabled={!key.trim() || status === 'Checking…'}>{status === 'Checking…' ? 'Checking…' : 'Save key'}</ActionButton>
      </div>
    </form>
    {status && status !== 'Checking…' && <p className="settings-help settings-status" role="status">{status}</p>}
  </Group>
}
