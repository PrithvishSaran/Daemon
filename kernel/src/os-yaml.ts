import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parse, stringify } from 'yaml'
import { z } from 'zod'
import { uuidv7 } from './ids.ts'

/** `<OS_HOME>/os.yaml`: non-secret install facts. Routes and caps live in Policy. */
const OsConfigSchema = z.object({
  installId: z.string().min(1),
  createdAt: z.string(),
  ownerPersonId: z.string().nullable(),
}).strict()

export type OsConfig = z.infer<typeof OsConfigSchema>

export function loadOrCreateOsConfig(path: string, now: Date): OsConfig {
  if (existsSync(path)) return OsConfigSchema.parse(parse(readFileSync(path, 'utf8')))
  const config: OsConfig = { installId: uuidv7(now.getTime()), createdAt: now.toISOString(), ownerPersonId: null }
  writeFileSync(path, `# daemon install facts. Not secret. Routes and caps are Policy, not here.\n${stringify(config)}`)
  return config
}
