import { mkdtempSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

const isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-cursor-connect-test-'))
// 测试隔离 HOME 后，打包子进程仍需复用启动本次测试的 Corepack 和 pnpm 运行时缓存。
const cacheRoot = process.env.LOCALAPPDATA ?? process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache')
const dataRoot = process.env.XDG_DATA_HOME ?? (process.platform === 'darwin' ? join(homedir(), 'Library')
  : process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'))
const isolatedEnv = {
  COREPACK_HOME: process.env.COREPACK_HOME ?? join(cacheRoot, 'node', 'corepack'),
  PNPM_HOME: process.env.PNPM_HOME ?? join(dataRoot, 'pnpm'),
  DSH_HOME: isolatedHome,
  HOME: isolatedHome,
  USERPROFILE: isolatedHome,
  LOCALAPPDATA: join(isolatedHome, 'AppData', 'Local'),
  APPDATA: join(isolatedHome, 'AppData', 'Roaming'),
  XDG_CONFIG_HOME: join(isolatedHome, '.config'),
}

const PACKAGE = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { name: string, version: string }

export default defineConfig({
  define: {
    __DSH_CURSOR_VERSION__: JSON.stringify(PACKAGE.version),
    __DSH_CURSOR_PACKAGE_NAME__: JSON.stringify(PACKAGE.name),
  },
  test: {
    setupFiles: ['./tests/setup-per-file-home.ts'],
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    environment: 'node',
    env: isolatedEnv,
    testTimeout: 30_000,
  },
})
