export function commitWebStreamNoReplace(
  savePath: string,
  stream: ReadableStream<Uint8Array> | null | undefined,
  options: { maxBytes: number; signal?: AbortSignal },
): Promise<{ bytes: number; sha256: string }>
