import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { defineConfig, Extension } from './config.js'
import { loadConfig } from './internal.js'

let tmpDir: string

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-config-test-'))
  vi.stubEnv('MPPX_CONFIG', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('defineConfig', () => {
  test('returns the config object as-is', () => {
    const config = defineConfig({ methods: [] })
    expect(config).toEqual({ methods: [] })
  })

  test('accepts method-agnostic payment extensions', () => {
    const extension = Extension.from({ preparePayment: vi.fn() })
    expect(defineConfig({ extensions: [extension] })).toEqual({ extensions: [extension] })
  })
})

describe('loadConfig', () => {
  test('returns undefined when no config file exists', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(tmpDir)
    const config = await loadConfig()
    expect(config).toBeUndefined()
    vi.mocked(process.cwd).mockRestore()
  })

  test('loads config from MPPX_CONFIG env var', async () => {
    const configPath = path.join(tmpDir, 'custom.mjs')
    fs.writeFileSync(configPath, 'export default { methods: [] }')
    vi.stubEnv('MPPX_CONFIG', configPath)
    const result = await loadConfig()
    expect(result?.config).toEqual({ methods: [] })
    expect(result?.path).toBe(configPath)
  })

  test('loads config from explicit config file', async () => {
    const configPath = path.join(tmpDir, 'custom.mjs')
    fs.writeFileSync(configPath, 'export default { methods: [] }')
    const result = await loadConfig(configPath)
    expect(result?.config).toEqual({ methods: [] })
    expect(result?.path).toBe(configPath)
  })

  test.each(['flag', 'env'])('loads a path containing URL-reserved characters via %s', (source) => {
    const configPath = path.join(tmpDir, 'config#draft%20v2.mjs')
    fs.writeFileSync(configPath, 'export default { methods: [] }')

    // Runs Node's own ESM loader: the Vitest module runner resolves imports differently.
    const script = `
      import { loadConfig } from './src/cli/internal.ts'
      console.log(JSON.stringify(await loadConfig(process.argv[1])))
    `
    const args = ['--import', 'tsx', '--input-type=module', '--eval', script]
    if (source === 'flag') args.push(configPath)
    const output = execFileSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...process.env, MPPX_CONFIG: source === 'env' ? configPath : '' },
    })
    expect(JSON.parse(output)).toEqual({ config: { methods: [] }, path: configPath })
  })

  test('returns undefined when MPPX_CONFIG points to nonexistent file', async () => {
    vi.stubEnv('MPPX_CONFIG', path.join(tmpDir, 'nonexistent.ts'))
    const config = await loadConfig()
    expect(config).toBeUndefined()
  })

  test('ignores mppx.config.mjs from cwd without explicit selection', async () => {
    const configPath = path.join(tmpDir, 'mppx.config.mjs')
    fs.writeFileSync(configPath, 'export default { methods: [] }')
    vi.spyOn(process, 'cwd').mockReturnValue(tmpDir)
    const result = await loadConfig()
    expect(result).toBeUndefined()
    vi.mocked(process.cwd).mockRestore()
  })

  test('does not walk up from cwd to find config', async () => {
    const nested = path.join(tmpDir, 'a', 'b', 'c')
    fs.mkdirSync(nested, { recursive: true })
    const configPath = path.join(tmpDir, 'mppx.config.mjs')
    fs.writeFileSync(configPath, 'export default { methods: [] }')
    vi.spyOn(process, 'cwd').mockReturnValue(nested)
    const result = await loadConfig()
    expect(result).toBeUndefined()
    vi.mocked(process.cwd).mockRestore()
  })

  test('MPPX_CONFIG loads even when cwd config exists', async () => {
    fs.writeFileSync(path.join(tmpDir, 'mppx.config.mjs'), 'export default { methods: ["cwd"] }')
    const envConfig = path.join(tmpDir, 'env.mjs')
    fs.writeFileSync(envConfig, 'export default { methods: ["env"] }')
    vi.stubEnv('MPPX_CONFIG', envConfig)
    vi.spyOn(process, 'cwd').mockReturnValue(tmpDir)
    const result = await loadConfig()
    expect(result?.config).toEqual({ methods: ['env'] })
    expect(result?.path).toBe(envConfig)
    vi.mocked(process.cwd).mockRestore()
  })
})
