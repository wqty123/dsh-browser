export interface EmbeddedAutofillOptions {
  readonly transport: 'postmessage' | 'binding'
  readonly token: string
  readonly capture?: 'none' | 'partial' | 'full'
  readonly extras?: string
  readonly proxyRoute?: string
}

export function embeddedSource(options: EmbeddedAutofillOptions): string
