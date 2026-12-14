/**
 * 独立 CLI 必须在没有宿主 peer 的环境里加载。
 *
 * `dsh plugin exec` 不会替子进程解析 peer。bin 的源码图和构建产物
 * 都不能出现裸的包名导入；宿主那一半仍然把 schemastery 留在外面。
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const root = resolve(dirname(import.meta.dirname), '.')
const libDir = join(root, 'lib')

function specifiersOf(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  const statement = /^[ \t]*(?:import|export)\b[^\n]*?\bfrom\s*["']([^"']+)["']/gm
  const sideEffect = /^[ \t]*import\s*["']([^"']+)["']/gm
  const dynamic = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g
  return [...new Set(
    [...source.matchAll(statement), ...source.matchAll(sideEffect), ...source.matchAll(dynamic)]
      .map(match => match[1] as string),
  )]
}

function reachableModules(entry: string): string[] {
  const seen = new Set<string>()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (seen.has(file) || !existsSync(file)) continue
    seen.add(file)
    for (const specifier of specifiersOf(file)) {
      if (!specifier.startsWith('.')) continue
      const resolved = resolve(dirname(file), specifier)
      queue.push(existsSync(resolved) ? resolved : `${resolved}.js`)
    }
  }
  return [...seen]
}

describe('CLI 不静态引用宿主 peer', () => {
  const built = existsSync(join(libDir, 'bin.js'))

  it.skipIf(!built)('lib/bin.js 能到达的模块没有裸包名导入', () => {
    const modules = reachableModules(join(libDir, 'bin.js'))
    expect(modules.some(file => file.endsWith('bin.js'))).toBe(true)
    const offenders: string[] = []
    for (const file of modules) {
      for (const specifier of specifiersOf(file)) {
        if (specifier.startsWith('.') || specifier.startsWith('node:')) continue
        offenders.push(`${file.slice(root.length + 1)} imports ${specifier}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it.skipIf(!built)('宿主入口与声明文件只引用外部宿主包', () => {
    const specifiers = specifiersOf(join(libDir, 'index.js'))
    expect(specifiers).toEqual(expect.arrayContaining([
      '@deepseek-ai/cordis', '@deepseek-ai/schemastery', '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-llm-pi-ai', '@earendil-works/pi-ai', '@earendil-works/pi-ai/api/openai-completions.lazy',
    ]))
    const types = readFileSync(join(libDir, 'index.d.ts'), 'utf8')
    expect(types).toContain('@deepseek-ai/dsh-attachment')
    expect(types).not.toMatch(/@module @deepseek-ai\/|node_modules[\\/]/u)
  })

  it.skipIf(!built)('客户端工厂按包名加载，React 和 JSX 运行时由宿主提供', () => {
    const code = readFileSync(join(libDir, 'client.js'), 'utf8')
    interface ClientModule {
      id: string
      factory(load: (id: string) => unknown): { inject: string[], apply: unknown }
      meta(): { stylesheets: Record<string, { text(): string }> }
    }
    const registered: ClientModule[] = []
    runInNewContext(code, { window: { __ModuleLoader__: { load: (entry: ClientModule) => registered.push(entry) } } })
    const entry = registered[0]
    if (entry === undefined) throw new Error('未登记客户端模块')
    expect(entry.id).toBe('dsh-cursor-connect')
    const require = createRequire(import.meta.url)
    const imports = new Set<string>()
    const client = entry.factory(id => {
      imports.add(id)
      return require(id)
    })
    expect([...imports].sort()).toEqual(['react', 'react/jsx-runtime'])
    expect(client.inject).toEqual(['slots', 'locale'])
    expect(typeof client.apply).toBe('function')
    expect(entry.meta().stylesheets['card.css']?.text()).toContain('.dsm-cursor-card')
  })

  it('从 src/bin.ts 走到的源码没有宿主 peer 导入', () => {
    const staticImports = (file: string): string[] => {
      const source = readFileSync(file, 'utf8')
      return [
        ...source.matchAll(/^[ \t]*import\b[^\n]*?\bfrom\s*['"]([^'"]+)['"]/gm),
        ...source.matchAll(/^[ \t]*import\s*['"]([^'"]+)['"]/gm),
      ].map(match => match[1] as string)
    }
    const seen = new Set<string>()
    const queue = [join(root, 'src', 'bin.ts')]
    const offenders: string[] = []
    while (queue.length > 0) {
      const file = queue.pop() as string
      if (seen.has(file) || !existsSync(file)) continue
      seen.add(file)
      for (const specifier of staticImports(file)) {
        if (specifier.startsWith('.')) {
          const base = resolve(dirname(file), specifier)
          for (const candidate of [base, `${base}.ts`, `${base}.tsx`]) {
            if (existsSync(candidate)) queue.push(candidate)
          }
          continue
        }
        if (specifier.startsWith('node:')) continue
        offenders.push(`${file.slice(root.length + 1)} statically imports ${specifier}`)
      }
    }
    expect(seen.size).toBeGreaterThan(1)
    expect(offenders).toEqual([])
  })
})
