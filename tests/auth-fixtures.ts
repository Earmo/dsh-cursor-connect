import { CURSOR_LOGIN_BACKEND } from '../src/auth-store.ts'
import type { CursorBrowserCredential } from '../src/auth-store.ts'

export const AUTH_FIXTURE_URL = 'https://cursor.com/loginDeepControl?challenge=example'
export const AUTH_FIXTURE_KEY = 'crsr_example_browser_key_0123456789'

export function browserCredential(now = Date.now()): CursorBrowserCredential {
  return {
    version: 1, backendUrl: CURSOR_LOGIN_BACKEND, apiKey: AUTH_FIXTURE_KEY,
    createdAtMs: now, apiKeyExpiresAtMs: now + 60_000, email: 'someone@example.com',
  }
}
