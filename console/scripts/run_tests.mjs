import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import esbuild from 'esbuild'

const testsRoot = path.resolve('./tests')

/** 递归收集 tests 目录下的 *.test.{ts,mjs,js} 测试文件 */
function collectTestFiles(dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectTestFiles(full))
    } else if (/\.test\.(ts|mjs|js)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out.sort()
}

const testFiles = collectTestFiles(testsRoot)
if (testFiles.length === 0) {
  console.error('No test files found under console/tests/.')
  process.exit(1)
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprobe-console-tests-'))
try {
  const compiledFiles = []
  for (const file of testFiles) {
    const rel = path.relative(testsRoot, file).replace(/\.[^.]+$/, '.mjs')
    const outfile = path.join(tmpDir, rel)
    fs.mkdirSync(path.dirname(outfile), { recursive: true })
    await esbuild.build({
      entryPoints: [file],
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      external: ['node:*'],
      alias: { '@': path.resolve('./src') },
      sourcemap: 'inline',
      logLevel: 'silent',
    })
    compiledFiles.push(outfile)
  }

  const res = spawnSync(process.execPath, ['--test', ...compiledFiles], {
    stdio: 'inherit',
  })
  process.exit(res.status ?? 1)
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
