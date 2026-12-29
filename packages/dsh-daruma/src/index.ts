/**
 * dsh-daruma — Daruma resilience plugin for DeepSeek Harness.
 *
 * Mounts the recovery engine on the agent loop's model-request extension
 * points:
 *
 * - `agent/request-error`: observe failures and decide the failover target.
 * - DSH >= 0.2.2: hand that target to the host with `agent.model.select()`,
 *   which the loop applies at the next step preparation. The loop fixes a
 *   step's selection before `agent/pre-step` and rejects provider/model changes
 *   in `agent/request`, and it retains that selection across retries, so a
 *   failover cannot move the turn that is already failing; the next turn runs
 *   on the target. The failure is left to the host (no retry is requested).
 * - Older hosts without `agent.model`: arm the target, swap the request config
 *   in `agent/request`, and own recovery by returning `{ kind: 'retry' }`.
 *   If such a host ignores the swap and pins the prepared selection (0.2.1
 *   releases that snapshot it), the repeated same-step failure is detected and
 *   not retried again, so the plugin cannot spin on the broken channel.
 *
 * It is intentionally downstream of the in-box `dsh-llm-retry`: that plugin
 * owns same-channel retry and delegates here (via `next()`) when it gives up,
 * so daruma only escalates after retry has exhausted its budget.
 *
 * That position is also read as evidence: a failure retry already spent its
 * budget on arrives as `retryExhausted` and opens the circuit on the first one,
 * instead of waiting for `failureBudget` failing turns (see `isRetryExhausted`).
 *
 * Additionally mounts the `/dsh-daruma` RPC channel (status, candidate
 * discovery, backup selection) for the web client UI. Recovery decisions are
 * recorded only in the JSONL audit log: appending `daruma/*` session events
 * leaves an unmarked type the host does not know, and current harnesses then
 * refuse to load the whole session.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import {
  channelIdOf,
  channelIdOfConfig,
  isRetryExhausted,
  toFailoverConfig,
  toFailureSignal,
  type EffortDisposition,
} from './mapping.ts'
import { resolveConfig, type PluginConfig } from './config.ts'
import { RecoveryEngine } from './engine.ts'
import { JsonFileChannelHealthStore } from './store.ts'
import { JsonlFailoverLogStore } from './failover-log.ts'
import type { DarumaFailoverEvent, DarumaGiveUpEvent } from './failover-events.ts'
import { mountStatus } from './status.ts'
import { mountRpc } from './rpc.ts'
import { modelId, type Channel, type ChannelId } from 'daruma-core'
import { mountWithWebTransport } from './host-mount.ts'
import { modelSelectorOf, selectionOf } from './model-selection.ts'

export const name = 'dsh-daruma'
export const inject = ['agents', 'settings', 'llm'] as const

export type { DarumaFailoverEvent, DarumaGiveUpEvent }

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'daruma/failover': DarumaFailoverEvent
    'daruma/give-up': DarumaGiveUpEvent
  }
}

/**
 * Record what the failover target did with the caller's reasoning effort.
 *
 * A dropped effort is a real change to the request (the target runs at its own
 * default level instead of the user's), so it has to be visible in the server
 * log rather than folded silently into the channel-switch line. `none-requested`
 * and `kept` are the ordinary cases and stay quiet.
 */
function logEffortDisposition(ctx: Context, target: Channel, effort: EffortDisposition): void {
  switch (effort.kind) {
    case 'none-requested':
    case 'kept':
      return
    case 'dropped-unsupported':
      ctx.logger.warn(
        `dsh-daruma: ${target.id} does not accept reasoning effort "${effort.effort}" `
        + `(advertised: ${effort.accepted.length > 0 ? effort.accepted.join(', ') : 'none'}); `
        + 'dropping it for the failover request so it can dispatch',
      )
      return
    case 'dropped-unverifiable':
      ctx.logger.warn(
        `dsh-daruma: could not resolve reasoning efforts for ${target.id}; `
        + `dropping "${effort.effort}" so the failover request can dispatch`,
      )
  }
}

export function apply(ctx: Context, rawConfig: PluginConfig = {}): void {
  const config = resolveConfig(rawConfig)
  const store = new JsonFileChannelHealthStore(config.stateFile)
  const engine = new RecoveryEngine(config, store)
  const failoverLog = new JsonlFailoverLogStore(config.logFile)
  const status = mountStatus(ctx.get('settings'), config.backupFile)
  ctx.logger.info(`dsh-daruma: backup channel stored via ${status.storageKind}`)

  // Boot record: one line per plugin start, so audits can align restart
  // boundaries with the failover/give-up lines that follow.
  failoverLog.append({
    kind: 'boot',
    t: Date.now(),
    pid: process.pid,
    channels: config.channels.map((channel) => channel.id),
    failureBudget: config.failureBudget,
    cooldownMs: config.cooldownMs,
    giveUpBudget: config.giveUpBudget,
  })

  // Per-agent channel currently in use (tracked from the last request).
  const currentChannel = new Map<string, ChannelId>()
  // Per-agent failover target armed on the previous failed request.
  // Legacy request-swap path only (hosts without `agent.model.select`).
  const pending = new Map<string, Channel>()
  // Per-agent config of the latest request. Needed on hosts with
  // `agent.model.select`: `agent/request-error` carries the provider but not
  // the model or reasoning effort, and a selection must be complete.
  const lastConfig = new Map<string, LlmCallConfig>()
  // Per-agent config `next()` yielded for the latest request, before any
  // legacy swap. A failure whose provider matches this but not the swapped
  // config means the host overrode the swap and dispatched the prepared one.
  const lastSeedConfig = new Map<string, LlmCallConfig>()
  // Per-agent failover already handed to the host's model selector. A repeat
  // failure of the same turn/step on the same channel means another retry
  // owner re-dispatched the fixed selection; there is nothing new to switch.
  const selectionFailovers = new Map<string, { turn: number; step: number; from: ChannelId }>()
  // Per-agent legacy swap already armed for a failed turn/step. A repeat on
  // the same channel means the host ignored the swap and kept the prepared
  // selection; requesting another retry would loop on the broken channel.
  const legacyFailovers = new Map<string, { turn: number; step: number; from: ChannelId }>()
  // Agents whose latest request-attempt failed and has not been followed by a
  // fresh request yet. `agent/pre-step` infers "the last request succeeded"
  // only when the agent is absent here (see onSuccess wiring below).
  const failedSinceRequest = new Set<string>()

  /** The user-chosen backup channel, if set and healthy. */
  const backupChannel = (): Channel | undefined => {
    const backup = status.getBackup()
    if (backup === undefined) return undefined
    return { id: channelIdOf(backup.provider, backup.model), provider: backup.provider, model: modelId(backup.model) }
  }

  ctx.on('agent/request', async (payload, next) => {
    // A new request attempt supersedes any recorded failure attribution.
    failedSinceRequest.delete(payload.agent.id)
    const current: LlmCallConfig = await next()
    lastSeedConfig.set(payload.agent.id, current)
    lastConfig.set(payload.agent.id, current)
    const armed = pending.get(payload.agent.id)
    // On hosts with `agent.model.select`, failover goes through the selection
    // and the loop keeps this request's config as prepared. A leftover arm is
    // stale: swapping here would be rejected after step preparation.
    if (armed !== undefined && modelSelectorOf(payload.agent) === undefined) {
      pending.delete(payload.agent.id)
      const { config: swapped, effort } = await toFailoverConfig(current, armed, ctx.llm)
      lastConfig.set(payload.agent.id, swapped)
      currentChannel.set(payload.agent.id, channelIdOfConfig(swapped))
      ctx.logger.warn(
        `dsh-daruma: switching ${current.provider}/${current.model} -> ${swapped.provider}/${swapped.model}`,
      )
      logEffortDisposition(ctx, armed, effort)
      return swapped
    }
    if (armed !== undefined) pending.delete(payload.agent.id)
    currentChannel.set(payload.agent.id, channelIdOfConfig(current))
    return current
  })

  ctx.on('agent/request-error', async (payload, next): Promise<RequestErrorAction> => {
    failedSinceRequest.add(payload.agent.id)
    let channel = currentChannel.get(payload.agent.id) ?? channelIdOf(payload.provider, '')
    const seed = lastSeedConfig.get(payload.agent.id)
    const returned = lastConfig.get(payload.agent.id)
    if (
      seed !== undefined
      && returned !== undefined
      && seed.provider !== returned.provider
      && payload.provider === seed.provider
    ) {
      // The failure names the provider of the config `next()` yielded, not the
      // legacy swap we returned: the host overrode the swap and dispatched the
      // prepared selection. Attribute the failure to that channel.
      channel = channelIdOfConfig(seed)
    }
    const selector = modelSelectorOf(payload.agent)

    // The same turn/step failing again on the channel we just tried to leave
    // means the host kept the selection fixed at step preparation. Neither
    // generation lets a plugin change that selection for the current retries:
    // 0.2.2+ only offers `agent.model.select()` for the next step, and older
    // hosts may override an `agent/request` swap. Delegate to the host instead
    // of returning a retry that would dispatch the same failed channel again.
    const previous = selector !== undefined
      ? selectionFailovers.get(payload.agent.id)
      : legacyFailovers.get(payload.agent.id)
    if (
      previous !== undefined
      && previous.turn === payload.turn
      && previous.step === payload.step
      && previous.from === channel
    ) {
      ctx.logger.warn(
        `dsh-daruma: ${channel} failed again in the same turn/step after failover was requested; `
        + `the host kept the prepared model agent=${payload.agent.id} turn=${payload.turn} step=${payload.step}`,
      )
      return next()
    }

    // Reaching this listener already means the in-box retry declined the code;
    // for a code its own policy calls retryable, that is a spent budget rather
    // than a single attempt.
    const signal = toFailureSignal(
      payload.failure,
      channel,
      Date.now(),
      isRetryExhausted(payload.failure.code, payload.retryPolicy),
    )
    const plan = engine.onFailure(signal, backupChannel(), payload.agent.id)

    if (plan.verdict.kind === 'FAILOVER') {
      const target = plan.verdict.target
      const via = selector !== undefined ? 'agent.model.select' as const : 'agent/request' as const
      let applied = false
      if (selector !== undefined) {
        const failed = lastConfig.get(payload.agent.id)
        if (failed !== undefined) {
          const { config: routed, effort } = await toFailoverConfig(failed, target, ctx.llm)
          try {
            selector.select(selectionOf(routed))
            applied = true
            selectionFailovers.set(payload.agent.id, {
              turn: payload.turn,
              step: payload.step,
              from: channel,
            })
            pending.delete(payload.agent.id)
            logEffortDisposition(ctx, target, effort)
          } catch (error) {
            ctx.logger.error(
              `dsh-daruma: agent.model.select() rejected ${target.id}: ${String(error)}; `
              + 'leaving the failure to the host',
            )
          }
        } else {
          ctx.logger.error(
            `dsh-daruma: no request config recorded for agent=${payload.agent.id}; `
            + `cannot build a model selection for ${target.id}`,
          )
        }
      } else {
        applied = true
        legacyFailovers.set(payload.agent.id, { turn: payload.turn, step: payload.step, from: channel })
        pending.set(payload.agent.id, target)
      }
      const at = Date.now()
      failoverLog.append({
        kind: 'failover',
        t: at,
        agentId: payload.agent.id,
        from: channel,
        to: target.id,
        reason: signal.code,
        status: payload.failure.status,
        via,
        ...(applied ? {} : { applied: false as const }),
        // Audit trail for *why now*: an escalated switch is not a counted one.
        ...(signal.retryExhausted === true ? { retryExhausted: true } : {}),
        turn: payload.turn,
        step: payload.step,
        failoverCount: plan.failoverCount,
        giveUpBudget: engine.giveUpBudget,
      })
      ctx.logger.warn(
        `dsh-daruma: failover ${channel} -> ${target.id} (${signal.code}) via ${via} `
        + `agent=${payload.agent.id} turn=${payload.turn} step=${payload.step}`
        + (selector !== undefined ? ' (host applies the selection at the next step preparation)' : ''),
      )
      // With a host-owned selection there is no safe in-step retry: the loop
      // would re-dispatch the failed channel. The next step uses the target.
      if (!applied || selector !== undefined) return next()
      return { kind: 'retry' }
    }

    if (plan.verdict.kind === 'GIVE_UP') {
      const reason = plan.verdict.reason === 'no-routable-fallback' ? 'no-routable-fallback' : 'give-up-budget-exhausted'
      failoverLog.append({
        kind: 'give-up',
        t: Date.now(),
        agentId: payload.agent.id,
        from: channel,
        reason,
        status: payload.failure.status,
        turn: payload.turn,
        step: payload.step,
        failoverCount: plan.failoverCount,
        giveUpBudget: engine.giveUpBudget,
      })
      ctx.logger.error(`dsh-daruma: giving up (${plan.verdict.reason})`)
    }

    // RETRY_NOW / GIVE_UP: delegate downstream (retry may still own it).
    return next()
  })

  // The host exposes no request-success event. Two adjacent host events prove
  // "the previous model request completed without erroring":
  //   1. `agent/pre-step` — the loop proposes the next step;
  //   2. `agent/turn-stopping` — the turn is about to close.
  // At either point, `currentChannel` still names the channel of the last
  // request, so it earns a success record — unless a failure is still
  // un-attributed (`failedSinceRequest`), which gates the false-positive
  // where the turn died on an error and never sent another request.
  // The turn-stopping arm is what makes single-step tasks (headless one-shot
  // prompts) reset health: their only pre-step fires before any request.
  // Never blocks the host loop: errors are logged and swallowed; the
  // pre-step waterfall always calls through.
  const recordInferredSuccess = (agentId: string): void => {
    const channel = currentChannel.get(agentId)
    if (channel !== undefined && !failedSinceRequest.has(agentId)) {
      engine.onSuccess(channel)
    }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      recordInferredSuccess(payload.agent.id)
    } catch (error) {
      ctx.logger.warn(`dsh-daruma: success recording failed: ${String(error)}`)
    }
    return next()
  })

  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      recordInferredSuccess(agent.id)
    } catch (error) {
      ctx.logger.warn(`dsh-daruma: success recording failed: ${String(error)}`)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    currentChannel.delete(agent.id)
    pending.delete(agent.id)
    lastConfig.delete(agent.id)
    lastSeedConfig.delete(agent.id)
    selectionFailovers.delete(agent.id)
    legacyFailovers.delete(agent.id)
    failedSinceRequest.delete(agent.id)
    engine.clearScope(agent.id)
  })

  // The web transport arrives when the host provides it — on some host
  // generations only after an async setup step — so the RPC channel mounts
  // from an injection callback instead of a synchronous service read.
  mountWithWebTransport(ctx, (transportCtx) => {
    mountRpc(transportCtx, {
      engine,
      currentChannel,
      status,
      getLlm: () => ctx.llm,
      getSettings: () => ctx.get('settings'),
    })
  })
}
