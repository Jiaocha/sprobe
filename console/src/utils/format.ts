export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—'
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1)
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`
}

export function formatSpeed(bytesPerSec: number | null | undefined): string {
  if (bytesPerSec === null || bytesPerSec === undefined) return '—'
  if (bytesPerSec < 1024) return `${bytesPerSec.toFixed(0)} B/s`
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—'
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return `${d}天 ${h}时 ${m}分`
  if (h > 0) return `${h}时 ${m}分`
  return `${Math.floor(seconds)}秒`
}

export function formatRatio(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined) return '—'
  return `${(ratio * 100).toFixed(1)}%`
}

export function getRegionBadge(labels?: Record<string, string>): { flag: string; name: string } {
  if (!labels) return { flag: '🌐', name: '全局节点' }
  const r = (labels.region || labels.country || labels.location || '').toLowerCase()
  if (
    r.includes('shanghai') ||
    r.includes('beijing') ||
    r.includes('cn') ||
    r.includes('guangzhou') ||
    r.includes('hangzhou')
  ) {
    return { flag: '🇨🇳', name: labels.region || '中国' }
  }
  if (
    r.includes('us') ||
    r.includes('la') ||
    r.includes('silicon') ||
    r.includes('virginia') ||
    r.includes('america')
  ) {
    return { flag: '🇺🇸', name: labels.region || '美西' }
  }
  if (r.includes('jp') || r.includes('tokyo') || r.includes('osaka')) {
    return { flag: '🇯🇵', name: labels.region || '日本' }
  }
  if (r.includes('hk') || r.includes('hongkong')) {
    return { flag: '🇭🇰', name: labels.region || '香港' }
  }
  if (r.includes('sg') || r.includes('singapore')) {
    return { flag: '🇸🇬', name: labels.region || '新加坡' }
  }
  if (r.includes('de') || r.includes('frankfurt') || r.includes('germany')) {
    return { flag: '🇩🇪', name: labels.region || '德国' }
  }
  return { flag: '🌐', name: labels.region || '通用' }
}
