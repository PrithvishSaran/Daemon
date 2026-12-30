import { Readable, Writable } from 'node:stream'
import { ClientSideConnection, PROTOCOL_VERSION, type SessionNotification, ndJsonStream } from '@agentclientprotocol/sdk'
import type { ModelBroker } from '@daemon/broker'
import { type HandsPaths, type Policy, resolveRoute } from '@daemon/contract'
import { HandsClient, type KernelClient } from '@daemon/core'
import { type Place, localPlace, proxyWith } from './place.ts'
import { Activity } from './watchdog.ts'

/**
 * One hands-world ACP session: mint the bearer, register the placeholder with the
 * broker, spawn the child through the hands daemon with the baton URL and the egress proxy, attach
 * its stdio, open the session in `cwd` and set the reasoning effort. Every session update feeds the
 * watchdog's `Activity`. `close()` always runs: it unregisters the placeholder and kills the child.
 */

export interface AcpDeps {
  readonly kernel: KernelClient
  readonly hands: HandsPaths
  readonly broker: ModelBroker
  readonly endpoints: { readonly batonUrl: string, readonly proxyUrl: string }
}

export interface AcpSession {
  readonly connection: ClientSideConnection
  readonly sessionId: string
  /** Resolves when the child process goes away. */
  readonly exited: Promise<'exited'>
  readonly activity: Activity
  close(): Promise<void>
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** A JWT-shaped placeholder: pi-ai reads the account claim from it; its signature is the leg bearer. */
export function placeholderToken(ticketId: string, bearer: string): string {
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ 'https://api.openai.com/auth': { chatgpt_account_id: `daemon-${ticketId}` }, exp: 4102444800 })}.${bearer}`
}

/** The hands broker only serves Codex. A different host default leaves hands on its own profile. */
export function handsRoute(policy: Policy, role: 'worker' | 'checker'): { model: string, effort: string } {
  const route = resolveRoute(policy, role)
  const explicit = policy.routes.roles[role] !== undefined
  if (explicit && route.provider !== 'openai-codex') throw new Error(role + ' requires an openai-codex route on the hands broker')
  const effort = role === 'worker' ? policy.tickets.workerEffort : policy.tickets.checker.effort
  return {
    model: route.provider === 'openai-codex' ? route.model : 'gpt-6.1-terra',
    effort: explicit && route.effort ? route.effort : effort,
  }
}

export async function openAcp(deps: AcpDeps, options: {
  ticketId: string, session: string, cwd: string, bearer: string, role: 'worker' | 'campaign' | 'checker' | 'replay', brokerRole: 'worker' | 'checker' | 'learner', effort: string, model: string
  /** The Ticket's class, for the skill library's `taskClasses` scopes. */
  taskClass?: string
  /** The Ticket's site name, for skill and rule scopes. */
  site?: string
  /** Where the child runs; this machine's hands world by default. */
  place?: Place
}): Promise<AcpSession> {
  const { ticketId, bearer } = options
  const place = options.place ?? localPlace(deps)
  const placeholder = placeholderToken(ticketId, bearer)
  // A replay run has no Ticket: no baton, and its model use is the learner's.
  const replay = options.role === 'replay'
  deps.broker.register(placeholder, { ticketId, role: options.brokerRole, billTicket: !replay })
  let control: HandsClient | undefined
  let spawnId: string | undefined
  const close = async () => {
    deps.broker.unregister(placeholder)
    if (spawnId !== undefined) await control?.kill(spawnId).catch(() => false)
    control?.close()
  }
  try {
    control = await HandsClient.connect(place.target)
    const proxy = proxyWith(place.proxyUrl, ticketId, bearer)
    ;({ spawnId } = await control.spawn({
      ticketId, session: options.session, cwd: options.cwd,
      env: {
        DAEMON_BROKER_URL: place.brokerUrl(ticketId), DAEMON_HANDS_TOKEN: placeholder, HTTPS_PROXY: proxy, HTTP_PROXY: proxy,
        DAEMON_SKILL_LIBRARY: place.library, ...options.taskClass ? { DAEMON_TICKET_CLASS: options.taskClass } : {}, ...options.site ? { DAEMON_SITE: options.site } : {},
        ...replay ? {} : { DAEMON_BATON_URL: place.batonUrl, DAEMON_BATON_ROLE: options.role },
      },
    }))
    const stdio = await HandsClient.attach(place.target, spawnId)
    const exited = new Promise<'exited'>(resolve => stdio.once('close', () => resolve('exited')))
    const activity = new Activity()
    const connection = new ClientSideConnection(() => ({
      sessionUpdate: async (note: SessionNotification) => activity.update(note.update),
      // Approvals happen at the effect level in the host; a worker never escalates.
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    }), ndJsonStream(Writable.toWeb(stdio) as WritableStream<Uint8Array>, Readable.toWeb(stdio) as ReadableStream<Uint8Array>))
    await connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId, configOptions } = await connection.newSession({ cwd: options.cwd, mcpServers: [] })
    // dsh's AcpModelControl encodes the route as a JSON pair. Select it before its dependent effort.
    const value = JSON.stringify(['openai-codex', options.model])
    if (configOptions?.find(option => option.id === 'model')?.currentValue !== value) {
      await connection.setSessionConfigOption({ sessionId, configId: 'model', value })
    }
    await connection.setSessionConfigOption({ sessionId, configId: 'reasoning_effort', value: options.effort })
    return { connection, sessionId, exited, activity, close }
  } catch (error) {
    await close()
    throw error
  }
}
