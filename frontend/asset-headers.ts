export function staticAssetHeaders(files: string[]) {
  const headers = ['/assets/*', '/brand/*'].map(path =>
    `${path}\n  Content-Security-Policy: frame-ancestors 'none'\n  X-Frame-Options: DENY`
  )
  // A missing /assets/* navigation can return index.html. Never make that fallback immutable.
  for (const file of files) {
    if (/^assets\/[\w.-]+-[\w-]{8}\.(js|css)$/.test(file)) {
      headers.push(`/${file}\n  Cache-Control: public, max-age=31536000, immutable`)
    }
  }
  return headers.join('\n') + '\n'
}
