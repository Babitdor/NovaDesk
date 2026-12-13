import { useId, useRef, useState } from 'react'

import { useNovaConnect } from './useNovaConnect'
import {
  cancelNovaConnectPairing, connectionLabel, forgetNovaConnectDevice, pairNovaConnect, setNovaConnect,
  type NovaConnectStatus,
} from '../lib/novaconnect'
import { ActionButton, Group, Toggle } from './SettingsRows'

function PairingCode({ status, onCancel }: { status: NovaConnectStatus; onCancel: () => void }) {
  if (!status.pairingCode) return null
  return <div className="novaconnect-pairing" role="status">
    <span>On the other device, open <strong>{status.addresses[0] ?? `port ${status.port}`}</strong> and enter</span>
    <code aria-label="Pairing code">{status.pairingCode.slice(0, 3)} {status.pairingCode.slice(3)}</code>
    <small>Single use{status.pairingExpiresAt ? `, until ${new Date(status.pairingExpiresAt * 1000).toLocaleTimeString()}` : ''}.</small>
    <button type="button" className="ghost" onClick={onCancel}>Cancel pairing</button>
  </div>
}

function DeviceList({ status, onForget }: { status: NovaConnectStatus; onForget: (id: string) => void }) {
  if (!status.devices.length) return null
  return <ul className="novaconnect-devices" aria-label="Paired devices">
    {status.devices.map((device) => <li key={device.id}>
      <span className="novaconnect-dot" data-online={device.online} aria-hidden="true" />
      <span><strong>{device.name}</strong>
        <small>{device.online ? 'Connected' : device.lastSeen ? `Last seen ${new Date(device.lastSeen * 1000).toLocaleString()}` : 'Not seen yet'}</small>
      </span>
      <button type="button" className="ghost" onClick={() => onForget(device.id)}>Disconnect</button>
    </li>)}
  </ul>
}

/// Settings → Connections → NovaConnect: the switch, pairing and devices of the
/// code-paired link to the task chosen in the composer.
export function NovaConnectSettings() {
  const { status, error, run } = useNovaConnect()
  const [port, setPort] = useState('')
  const enabled = Boolean(status?.enabled)
  return <Group title="Link a task (browser or computer)">
    <Toggle title="Allow linking a task" checked={enabled}
      detail="Lets a paired phone or computer on this network follow the task you link from the composer, send it messages and stop it. Plain HTTP on your local network; pair only devices you own."
      onChange={(on) => void run(() => setNovaConnect(on, Number(port) || undefined))} />
    <div className="settings-row">
      <span><strong>Status</strong><small>{connectionLabel(status)}{status?.listening && status.addresses.length ? ` · ${status.addresses.join(', ')}` : ''}</small></span>
    </div>
    <label className="settings-row">
      <span><strong>Port</strong><small>Where devices on this network connect. 1024 or higher.</small></span>
      <input aria-label="NovaConnect port" inputMode="numeric" placeholder={String(status?.port ?? 47820)} value={port}
        onChange={(event) => setPort(event.target.value.replace(/\D/g, '').slice(0, 5))}
        onBlur={() => { if (enabled && Number(port) >= 1024) void run(() => setNovaConnect(true, Number(port))) }} />
    </label>
    {status?.listening && !status.pairingCode && <div className="settings-row">
      <span><strong>Pair a device</strong><small>Shows a one-time code to enter on the device.</small></span>
      <ActionButton icon="plus" type="button" onClick={() => void run(pairNovaConnect)}>Pair a device</ActionButton>
    </div>}
    {status && <PairingCode status={status} onCancel={() => void run(cancelNovaConnectPairing)} />}
    {status && <DeviceList status={status} onForget={(id) => void run(() => forgetNovaConnectDevice(id))} />}
    {(error || status?.error) && <p className="settings-help" role="alert">{error || status?.error}</p>}
  </Group>
}

function Signal() {
  return <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
    <rect x="5" y="1.8" width="6" height="12.4" rx="1.4" />
    <path d="M7.2 11.8h1.6M2.6 5.4a5 5 0 0 0 0 5.2M13.4 5.4a5 5 0 0 1 0 5.2" />
  </svg>
}

/// The composer's NovaConnect control: link this task to paired devices, see who
/// is connected, pair another device without leaving the task.
export function NovaConnectPanel({ linked, onLink, onOpenSettings }: {
  linked: boolean
  onLink: (on: boolean) => void
  onOpenSettings: () => void
}) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const { status, error, run, refresh } = useNovaConnect()
  const label = connectionLabel(status)
  const online = status?.devices.some((device) => device.online) ?? false
  return <>
    <button type="button" className="ghost composer-picker-trigger novaconnect-trigger" data-on={linked} data-online={linked && online}
      aria-label={`NovaConnect: ${linked ? 'linked' : 'off'}, ${label}`}
      title={linked ? `NovaConnect · ${label}` : 'NovaConnect: follow and message this task from a paired device'}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id} popoverTarget={id}>
      <Signal />
    </button>
    <div ref={panel} id={id} className="composer-menu council-menu novaconnect-menu" popover="auto" role="dialog" aria-label="NovaConnect"
      onToggle={(event) => { setOpen(event.newState === 'open'); if (event.newState === 'open') refresh() }}>
      <header className="council-head">
        <strong>NovaConnect</strong>
        <button type="button" role="switch" aria-checked={linked} aria-label="Link this task to NovaConnect" className="council-switch"
          onClick={() => {
            if (!linked && !status?.enabled) void run(() => setNovaConnect(true))
            onLink(!linked)
          }}><span /></button>
      </header>
      <p className="council-note">{linked
        ? 'Paired devices follow this task and can message or stop it.'
        : 'Link this task so a paired phone or computer can follow it, send messages and stop it. One task is linked at a time.'}</p>
      <p className="novaconnect-state"><span className="novaconnect-dot" data-online={online} aria-hidden="true" />{label}</p>
      {status?.listening && !status.pairingCode &&
        <button type="button" className="ghost" onClick={() => void run(pairNovaConnect)}>Pair a device</button>}
      {status && <PairingCode status={status} onCancel={() => void run(cancelNovaConnectPairing)} />}
      {status && <DeviceList status={status} onForget={(device) => void run(() => forgetNovaConnectDevice(device))} />}
      {(error || status?.error) && <p className="council-note" role="alert">{error || status?.error}</p>}
      <button type="button" className="ghost" onClick={() => { panel.current?.hidePopover(); onOpenSettings() }}>Connection settings</button>
    </div>
  </>
}
