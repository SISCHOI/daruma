/**
 * Regression for the DSH 0.2.2+ step-preparation selection conflict (issue #11).
 *
 * The loop snapshots `agent.model.current()` before step preparation and, after
 * `await next()` on `agent/request`, rejects any provider/model different from
 * that snapshot:
 *
 *   agent "session-…": agent/request proposed "mt/glm-5.2" after step
 *   preparation fixed "deepseek-official/deepseek-v4-flash"; use
 *   agent.model.select() before step preparation
 *
 * It also retains the selection across retries of the open step. These tests
 * drive the plugin hooks with an agent whose `model.select` records the next
 * step's selection, and a `prepareStep` helper that mirrors the host's guard,
 * so the ordering (select before the next preparation, never an in-step swap)
 * and the legacy-host safety valve are both covered.
 */

import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  ReasoningEffortId,
  type LlmCallConfig,
  type LlmResolvedModelInfo,
} from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply } from './index.ts'
import { channelIdOfConfig } from './mapping.ts'

const AGENT_ID = 'session-selection-1'

const BASE: LlmCallConfig = {
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  reasoningEffort: ReasoningEffortId('high'),
  maxTokens: 256_000,
}

const TARGET = { provider: 'mt', model: 'glm-5.2' }

interface Selection {
  provider: string
  model: string
  reasoningEffort?: string
}

type Listener = (payload: unknown, next: () => Promise<unknown>) => unknown

interface Harness {
  readonly logs: string[]
  readonly dir: string
  readonly fire: (event: string, payload: unknown, next?: () => Promise<unknown>) => Promise<unknown>
  readonly readLog: () => Array<Record<string, unknown>>
}

const dirs: string[] = []

function modelInfo(efforts: readonly string[] | undefined): LlmResolvedModelInfo {
  return {
    provider: 'mt',
    id: 'glm-5.2',
    name: 'GLM 5.2',
    ...(efforts === undefined
      ? {}
      : { reasoning: { efforts: efforts.map((id) => ({ id: ReasoningEffortId(id), name: id })) } }),
  } as LlmResolvedModelInfo
}

function harness(options: {
  readonly efforts?: readonly string[] | undefined
  readonly channels?: readonly { provider: string; model: string }[]
} = {}): Harness {
  const logs: string[] = []
  const listeners = new Map<string, Listener>()
  const dir = mkdtempSync(join(tmpdir(), 'daruma-selection-'))
  dirs.push(dir)
  const scope = { get: () => ({}), update: async () => {}, watch: () => () => {} }
  const ctx = {
    logger: {
      info: (message: string) => { logs.push(`info: ${message}`) },
      warn: (message: string) => { logs.push(`warn: ${message}`) },
      error: (message: string) => { logs.push(`error: ${message}`) },
    },
    on: (event: string, listener: Listener) => {
      listeners.set(event, listener)
      return () => { listeners.delete(event) }
    },
    inject: () => ({}),
    get: (name: string) => (name === 'settings' ? { register: () => scope, mutate: async () => {} } : undefined),
    settings: { register: () => scope, mutate: async () => {} },
    llm: {
      resolveModelInfo: async () => modelInfo(options.efforts),
    },
  } as unknown as Context

  apply(ctx, {
    channels: options.channels ?? [TARGET],
    failureBudget: 1,
    cooldownMs: 30_000,
    giveUpBudget: 8,
    stateFile: join(dir, 'channel-health.json'),
  })

  return {
    logs,
    dir,
    async fire(event, payload, next = async () => undefined) {
      const listener = listeners.get(event)
      if (listener === undefined) throw new Error(`no listener registered for ${event}`)
      return await listener(payload, next)
    },
    readLog() {
      return readFileSync(join(dir, 'failover-log.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    },
  }
}

/** An agent handle shaped like DSH 0.2.2+: the host owns `model.select()`. */
function selectorAgent(select: (selection: Selection) => void): Agent {
  return { id: AGENT_ID, model: { select }, session: { append: vi.fn() } } as unknown as Agent
}

/** An agent handle shaped like older hosts: no `model` property at all. */
function legacyAgent(): Agent {
  return { id: AGENT_ID, session: { append: vi.fn() } } as unknown as Agent
}

/**
 * One call of the host's `prepareRequest`: seed `agent/request` from the step's
 * fixed selection, then reject a proposed provider/model/effort that differs,
 * exactly as `dsh-agent-loop` does after step preparation.
 */
async function prepareStep(h: Harness, agent: Agent, selection: Selection): Promise<LlmCallConfig> {
  const seeded: LlmCallConfig = { ...BASE, provider: selection.provider, model: selection.model }
  if (selection.reasoningEffort === undefined) delete seeded.reasoningEffort
  else seeded.reasoningEffort = ReasoningEffortId(selection.reasoningEffort)
  const proposed = await h.fire('agent/request', { agent }, async () => ({ ...seeded })) as LlmCallConfig
  if (proposed.provider !== selection.provider || proposed.model !== selection.model) {
    throw new Error(
      `agent "${agent.id}": agent/request proposed "${proposed.provider}/${proposed.model}" `
      + `after step preparation fixed "${selection.provider}/${selection.model}"; `
      + 'use agent.model.select() before step preparation',
    )
  }
  if ((proposed.reasoningEffort ?? undefined) !== (selection.reasoningEffort ?? undefined)) {
    throw new Error(
      `agent "${agent.id}": agent/request proposed reasoning effort "${String(proposed.reasoningEffort)}" `
      + `after step preparation fixed "${String(selection.reasoningEffort)}"; `
      + 'use agent.model.select() before step preparation',
    )
  }
  return proposed
}

function failure(agent: Agent, turn = 26, step = 1, provider = BASE.provider): Record<string, unknown> {
  return {
    agent,
    failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'too long' },
    turn,
    step,
    provider,
  }
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('failover on hosts with agent.model.select()', () => {
  it('selects the target for the next step instead of swapping the fixed request', async () => {
    const select = vi.fn<(selection: Selection) => void>()
    const agent = selectorAgent(select)
    const h = harness({ efforts: undefined })

    await prepareStep(h, agent, BASE)
    const action = await h.fire('agent/request-error', failure(agent), async () => undefined)

    // No in-step retry: the loop would re-dispatch the failed fixed selection.
    expect(action).toBeUndefined()
    expect(select).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith(TARGET)
    expect(Object.keys(select.mock.calls[0]![0])).toEqual(['provider', 'model'])

    // The next step is prepared from the recorded selection; the request
    // waterfall passes it through and the host's guard is satisfied.
    const next = await prepareStep(h, agent, select.mock.calls[0]![0])
    expect(next).toMatchObject(TARGET)
    expect(next.reasoningEffort).toBeUndefined()

    const records = h.readLog().filter((record) => record.kind === 'failover')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      from: channelIdOfConfig(BASE),
      to: channelIdOfConfig({ ...BASE, ...TARGET }),
      via: 'agent.model.select',
    })
    expect(records[0]!.applied).toBeUndefined()
  })

  it('keeps the caller effort when the target advertises it', async () => {
    const select = vi.fn<(selection: Selection) => void>()
    const agent = selectorAgent(select)
    const h = harness({ efforts: ['high'] })

    await prepareStep(h, agent, BASE)
    await h.fire('agent/request-error', failure(agent), async () => undefined)

    expect(select).toHaveBeenCalledWith({ ...TARGET, reasoningEffort: 'high' })
    const next = await prepareStep(h, agent, select.mock.calls[0]![0])
    expect(next.reasoningEffort).toBe('high')
  })

  it('walks the fallback chain across steps when the selected target also fails', async () => {
    const select = vi.fn<(selection: Selection) => void>()
    const agent = selectorAgent(select)
    const h = harness({
      efforts: undefined,
      channels: [TARGET, { provider: 'mt2', model: 'glm-6' }],
    })

    await prepareStep(h, agent, BASE)
    await h.fire('agent/request-error', failure(agent, 1, 1), async () => undefined)
    expect(select.mock.calls[0]![0]).toEqual(TARGET)

    const secondSelection = select.mock.calls[0]![0]
    await prepareStep(h, agent, secondSelection)
    const action = await h.fire(
      'agent/request-error',
      failure(agent, 2, 1, secondSelection.provider),
      async () => undefined,
    )
    expect(action).toBeUndefined()
    expect(select).toHaveBeenCalledTimes(2)
    expect(select.mock.calls[1]![0]).toEqual({ provider: 'mt2', model: 'glm-6' })
  })

  it('does not re-count or re-log when a retry owner repeats the fixed step failure', async () => {
    const select = vi.fn<(selection: Selection) => void>()
    const agent = selectorAgent(select)
    const h = harness({ efforts: undefined })

    await prepareStep(h, agent, BASE)
    await h.fire('agent/request-error', failure(agent), async () => undefined)
    const second = await h.fire('agent/request-error', failure(agent), async () => undefined)

    expect(second).toBeUndefined()
    expect(select).toHaveBeenCalledTimes(1)
    expect(h.readLog().filter((record) => record.kind === 'failover')).toHaveLength(1)
    expect(h.logs.some((line) => line.includes('failed again in the same turn/step'))).toBe(true)
  })

  it('leaves the failure to the host when the selection is rejected', async () => {
    const select = vi.fn<(selection: Selection) => void>(() => {
      throw new Error('UNKNOWN_MODEL')
    })
    const agent = selectorAgent(select)
    const h = harness({ efforts: undefined })

    await prepareStep(h, agent, BASE)
    const action = await h.fire('agent/request-error', failure(agent), async () => undefined)

    expect(action).toBeUndefined()
    expect(h.logs.some((line) => line.includes('agent.model.select() rejected'))).toBe(true)
    const records = h.readLog().filter((record) => record.kind === 'failover')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ via: 'agent.model.select', applied: false })
    // No request-stage swap was attempted, so the unchanged next step is fine.
    await expect(prepareStep(h, agent, BASE)).resolves.toMatchObject({
      provider: BASE.provider,
      model: BASE.model,
    })
  })
})

describe('legacy hosts without agent.model.select()', () => {
  it('stops after one ineffective swap when the host keeps the prepared selection', async () => {
    const agent = legacyAgent()
    const h = harness({ efforts: undefined })

    await prepareStep(h, agent, BASE)
    const first = await h.fire('agent/request-error', failure(agent), async () => undefined)
    expect(first).toEqual({ kind: 'retry' })

    // The retry of the open step is seeded with the fixed BASE selection.
    // daruma returns the swapped target config, but a host that snapshots the
    // selection after `next()` dispatches BASE again and reports BASE's provider.
    const swapped = await prepareStepIgnoringSwap(h, agent)
    expect(swapped.provider).toBe(TARGET.provider)

    const second = await h.fire('agent/request-error', failure(agent), async () => undefined)
    expect(second).toBeUndefined()
    expect(h.logs.some((line) => line.includes('failed again in the same turn/step'))).toBe(true)
    const records = h.readLog()
    expect(records.filter((record) => record.kind === 'failover')).toHaveLength(1)
    expect(records.filter((record) => record.kind === 'failover')[0]).toMatchObject({
      via: 'agent/request',
      from: channelIdOfConfig(BASE),
      to: channelIdOfConfig({ ...BASE, ...TARGET }),
    })
    // The ignored retry was attributed to BASE, not to the target, so no
    // bogus failover or give-up record was produced for the healthy target.
    expect(records.filter((record) => record.kind === 'give-up')).toHaveLength(0)
  })
})

/**
 * Drive the legacy swap once and simulate a host that overrides it after
 * `await next()`: the returned config is the target, the dispatched one is BASE.
 */
async function prepareStepIgnoringSwap(h: Harness, agent: Agent): Promise<LlmCallConfig> {
  return await h.fire('agent/request', { agent }, async () => ({ ...BASE })) as LlmCallConfig
}
