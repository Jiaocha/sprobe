import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const maxKb = Number(process.argv.includes('--max-kb') ? process.argv[process.argv.indexOf('--max-kb') + 1] : 61)
const distDir = path.resolve('./dist')
const assetsDir = path.join(distDir, 'assets')

if (!fs.existsSync(assetsDir)) {
  console.error('dist/assets not found. Run npm run build first.')
  process.exit(1)
}

// 计算首屏关键资源 (index.html 中直接引用的 entry JS + CSS) 以及全量资源 gzip 体积
const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8')
const entryMatches = [...html.matchAll(/(?:src|href)="\/assets\/([^"]+)"/g)].map((m) => m[1])

let entryGzipBytes = 0
for (const file of entryMatches) {
  const full = path.join(assetsDir, file)
  if (!fs.existsSync(full)) continue
  const gz = zlib.gzipSync(fs.readFileSync(full), { level: 9 })
  entryGzipBytes += gz.length
  console.log(`  entry asset: ${file} -> ${(gz.length / 1024).toFixed(2)} KiB gzip`)
}

const entryKiB = entryGzipBytes / 1024
console.log(`Initial bundle (entry JS+CSS): ${entryKiB.toFixed(2)} KiB gzip (budget <= ${maxKb} KiB)`)

if (entryKiB > maxKb) {
  console.error(`ERROR: Initial gzip size ${entryKiB.toFixed(2)} KiB exceeds budget ${maxKb} KiB!`)
  process.exit(1)
}
