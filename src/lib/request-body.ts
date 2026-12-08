// Reads a request's body as text, or returns null when it's over `limit` bytes. A chunked body has no
// Content-Length, so the size is counted as the body arrives.
export async function readLimitedText(request: Request, limit: number): Promise<string | null> {
  if (Number(request.headers.get('content-length')) > limit) return null
  const reader = request.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.length
    if (size > limit) { await reader.cancel(); return null }
    chunks.push(value)
  }
  return new Blob(chunks).text()
}
