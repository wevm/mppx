// Where the Tempo Wallet access key lives: macOS keychain, or a 0600 file elsewhere.
// The key is one the user's Tempo Wallet authorized to spend from it, up to a limit, until an expiry.
// Keys are never logged.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type { Address, Hex } from 'viem'

import { config } from './config.ts'

const ACCESS_ITEM = ['-s', 'mpp-agent-access-key', '-a', 'mpp-agent']

const keychainGet = (item: string[]) => {
  try {
    return execFileSync('security', ['find-generic-password', ...item, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return undefined
  }
}
const keychainSet = (item: string[], label: string, value: string) =>
  execFileSync('security', ['add-generic-password', '-U', ...item, '-l', label, '-w', value], {
    stdio: 'ignore',
  })
const fileGet = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined)
function fileSet(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, value, { mode: 0o600 })
  chmodSync(path, 0o600)
}

export const describeAccessKey = () =>
  config.accessKeyStore === 'file' ? config.accessKeyFile : 'macOS keychain (mpp-agent-access-key)'

/** A Tempo Wallet access key: the agent signs with `privateKey`; payments come from `wallet`. */
export type AccessKeyRecord = {
  version: 1
  chainId: number
  wallet: Address // the user's Tempo Wallet (the payer)
  accessKey: Address // this agent's key
  privateKey: Hex
  keyAuthorization: Record<string, unknown> // the wallet's signed authorization (RPC form); sent with the first payment
  expiry: number // unix seconds
  limit: { token: Address; raw: string } // spending limit in token base units
  createdAt: string
}

export function readAccessKey(): AccessKeyRecord | null {
  const raw =
    config.accessKeyStore === 'file' ? fileGet(config.accessKeyFile) : keychainGet(ACCESS_ITEM)
  if (!raw?.trim()) return null
  let r: AccessKeyRecord
  try {
    r = JSON.parse(raw)
  } catch {
    throw new Error(`stored access key in ${describeAccessKey()} is malformed`)
  }
  const addr = (a: unknown) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a)
  if (
    r?.version !== 1 ||
    !addr(r.wallet) ||
    !addr(r.accessKey) ||
    !/^0x[0-9a-fA-F]{64}$/.test(r.privateKey ?? '') ||
    typeof r.expiry !== 'number' ||
    typeof r.chainId !== 'number' ||
    !r.keyAuthorization ||
    !/^\d+$/.test(r.limit?.raw ?? '')
  )
    throw new Error(`stored access key in ${describeAccessKey()} is malformed`)
  return r
}

export function storeAccessKey(record: AccessKeyRecord): void {
  const value = JSON.stringify(record)
  if (config.accessKeyStore === 'file') fileSet(config.accessKeyFile, value)
  else keychainSet(ACCESS_ITEM, 'mpp-agent Tempo Wallet access key', value)
}
