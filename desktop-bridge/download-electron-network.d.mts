export function downloadWithElectronNetwork(
  net: unknown,
  session: unknown,
  url: string,
  savePath: string,
  options: { maxBytes: number; signal?: AbortSignal },
): Promise<{
  mechanism: 'browser-session-network'
  finalOrigin: string
  status: number
  redirected: boolean
  bytes: number
  sha256: string
}>
