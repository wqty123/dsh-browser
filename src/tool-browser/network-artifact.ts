/**
 * Artifact persistence for large network-list outputs.
 * @module dsh-browser/tool-browser/network-artifact
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { workspaceFor } from './tools-web-fetch.ts'
import type { ToolDefinition } from './state.ts'
import type { ProbeRow } from './probe-client.ts'

/** Write the full matched network rows inside the task workspace and return the artifact evidence. */
export async function writeNetworkArtifact(
  ctx: Parameters<typeof workspaceFor>[0],
  exec: Parameters<ToolDefinition['execute']>[1],
  rows: readonly ProbeRow[],
): Promise<{ artifactPath: string; artifactSha256: string; artifactBytes: number }> {
  const workspace = await workspaceFor(ctx, exec)
  const directory = join(workspace, '.dsh-browser', 'network')
  await mkdir(directory, { recursive: true })
  const text = JSON.stringify({ capturedAt: new Date().toISOString(), entries: rows }, null, 2)
  const bytes = new TextEncoder().encode(text)
  const artifactPath = join(directory, `network-${randomUUID()}.json`)
  await writeFile(artifactPath, bytes)
  return { artifactPath, artifactBytes: bytes.length, artifactSha256: createHash('sha256').update(bytes).digest('hex') }
}
