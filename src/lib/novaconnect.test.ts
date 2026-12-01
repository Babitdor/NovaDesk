import { test } from 'node:test'
import assert from 'node:assert/strict'

import { connectionLabel, lastReply, type NovaConnectStatus } from './novaconnect.ts'

const base: NovaConnectStatus = { enabled: true, listening: true, port: 1, addresses: [], pairingCode: null,
  pairingExpiresAt: null, devices: [], linkedTask: null, error: null }

test('the last reply skips tools and trims from the front', () => {
  assert.equal(lastReply([
    { id: '1', kind: 'assistant', text: 'first' },
    { id: '2', kind: 'tool', callId: 'c', label: 'x', input: '' },
  ]), 'first')
  assert.equal(lastReply([{ id: '1', kind: 'assistant', text: 'abcdef' }], 3), '…def')
  assert.equal(lastReply([]), '')
})

test('the connection label says what a person can do next', () => {
  assert.equal(connectionLabel(null), 'Off')
  assert.equal(connectionLabel({ ...base, enabled: false }), 'Off')
  assert.equal(connectionLabel(base), 'No devices paired')
  assert.equal(connectionLabel({ ...base, devices: [{ id: 'a', name: 'p', pairedAt: 0, lastSeen: 0, online: true }] }), '1 device connected')
  assert.equal(connectionLabel({ ...base, listening: false, error: 'Port busy' }), 'Port busy')
})
