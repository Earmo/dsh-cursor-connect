import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

const isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-cursor-connect-test-'))
const isolatedEnv = {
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
