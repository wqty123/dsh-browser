export interface PackageManager {
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly shell: boolean
  readonly pnpm?: boolean
}

export interface EnsureElectronWrapperPackageOptions {
  readonly override?: string
  readonly runtimeDir: string
  readonly version: string
  readonly signal?: AbortSignal
  readonly env?: NodeJS.ProcessEnv
  readonly execPath?: string
  readonly platform?: NodeJS.Platform
  readonly stdio?: readonly ['ignore' | 'inherit' | 'pipe', 'ignore' | 'inherit' | 'pipe', 'ignore' | 'inherit' | 'pipe']
}

export function commandExists(command: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): boolean
export function bundledPnpmScript(env?: NodeJS.ProcessEnv, execPath?: string): string | undefined
export function resolvePackageManager(env?: NodeJS.ProcessEnv, execPath?: string, platform?: NodeJS.Platform): PackageManager | undefined
export function dependencyClosureComplete(packageDir: string, runtimeDir: string, seen?: ReadonlySet<string>): boolean
export function ensureElectronWrapperPackage(options: EnsureElectronWrapperPackageOptions): Promise<string>
export function moveStagedModules(stagingDir: string, runtimeDir: string): void
export function rewriteMovedLinks(directory: string, oldRoot: string, newRoot: string): void
export function createWindowsDirectoryJunction(target: string, linkPath: string, useSystemCommand?: boolean): void
