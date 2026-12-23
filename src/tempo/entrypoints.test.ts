import * as client from 'mppx/client'
import * as mcpClient from 'mppx/mcp/client'
import * as server from 'mppx/server'
import * as tempoClient from 'mppx/tempo/client'
import * as tempoServer from 'mppx/tempo/server'
import { expect, test } from 'vp/test'

test('mppx/mcp/client exports the same tempo namespace as mppx/client', () => {
  expect(mcpClient.tempo).toBe(client.tempo)
  expect(mcpClient.tempo.session).toBe(client.tempo.session)
})

test('mppx/tempo/client exports the same Tempo client methods as mppx/client', () => {
  expect(tempoClient.tempo).toBe(client.tempo)
  expect(tempoClient.sessionManager).toBe(client.sessionManager)
  expect(tempoClient.createChannelStore).toBe(client.createChannelStore)
  expect(tempoClient.createJsonChannelStore).toBe(client.createJsonChannelStore)
  expect(tempoClient.entryKey).toBe(client.entryKey)
  expect(tempoClient).not.toHaveProperty('stripe')
  expect(tempoClient).not.toHaveProperty('evm')
  for (const name of ['session', 'sessionMethod']) {
    expect(client).not.toHaveProperty(name)
    expect(tempoClient).not.toHaveProperty(name)
  }
})

test('mppx/tempo/server exports the same Tempo server method as mppx/server', () => {
  expect(tempoServer.tempo).toBe(server.tempo)
  expect(tempoServer.charge).toBeTypeOf('function')
  expect(tempoServer.session).toBeTypeOf('function')
  expect(tempoServer).not.toHaveProperty('stripe')
  expect(tempoServer).not.toHaveProperty('evm')
})
