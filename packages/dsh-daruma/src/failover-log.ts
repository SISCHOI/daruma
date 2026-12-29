/**
 * Append-only JSONL log of daruma's recovery decisions.
 *
 * This file is the only durable record of a channel switch. Plugin session
 * events are not written: a `daruma/*` type is unknown to the harness and,
 * without an `ignorable` marker the append API cannot set, the host refuses
 * to load the whole session.
 *
 * Failure semantics: logging must never break recovery. Every I/O error is
 * swallowed; the worst case is a missing or truncated line, never a lost
 * failover.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

/** Rotate when the log exceeds this size (kept to one `.1` generation). */
export const FAILOVER_LOG_ROTATE_BYTES = 2 * 1024 * 1024

/** One JSONL record. `kind` discriminates the payload shape. */
export type FailoverLogRecord =
  | {
    readonly kind: 'failover'
    /** Epoch ms of the decision. */
    readonly t: number
    readonly agentId: string
    /** Channel the request failed on. */
    readonly from: string
    /** Channel recovery switched to. */
    readonly to: string
    /** Stable failure code, e.g. `RATE_LIMIT`. */
    readonly reason: string
    /**
     * Present when the switch was escalated by an already-exhausted same-channel
     * retry budget rather than by the failure counter. Absent means the ordinary
     * path, so older lines stay readable.
     */
    readonly retryExhausted?: boolean
    /** HTTP status of the failed request, when available. */
    readonly status?: number
    /**
     * How the switch was handed to the host. `agent.model.select` records the
     * target for the next step (DSH >= 0.2.2); `agent/request` is the legacy
     * in-flight request swap. Absent on lines written before this field existed.
     */
    readonly via?: 'agent.model.select' | 'agent/request'
    /**
     * Present only when the switch could not be handed to the host (the host
     * rejected the selection, or no request config was recorded to build one).
     * Absent means the switch was accepted.
     */
    readonly applied?: false
    /** Turn / step of the failed request. */
    readonly turn?: number
    readonly step?: number
    /** Scope failover count AFTER this decision. */
    readonly failoverCount?: number
    /** Scope give-up budget the count counts against. */
    readonly giveUpBudget?: number
  }
  | {
    readonly kind: 'give-up'
    readonly t: number
    readonly agentId: string
    readonly from: string
    /** `give-up-budget-exhausted` or `no-routable-fallback`. */
    readonly reason: string
    readonly status?: number
    readonly turn?: number
    readonly step?: number
    readonly failoverCount?: number
    readonly giveUpBudget?: number
  }
  | {
    readonly kind: 'boot'
    readonly t: number
    /** Plugin process id, to correlate with server restarts. */
    readonly pid: number
    /** Configured chain channel ids, priority order. */
    readonly channels: readonly string[]
    /** Configured budgets, for interpreting later records. */
    readonly failureBudget: number
    readonly cooldownMs: number
    readonly giveUpBudget: number
  }

export class JsonlFailoverLogStore {
  constructor(private readonly file: string) {}

  /** Append one record; rotate first when over budget. Never throws. */
  append(record: FailoverLogRecord): void {
    try {
      this.rotateIfNeeded()
      mkdirSync(dirname(this.file), { recursive: true })
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      // A lost log line must never take down recovery.
    }
  }

  private rotateIfNeeded(): void {
    try {
      if (statSync(this.file).size < FAILOVER_LOG_ROTATE_BYTES) return
      renameSync(this.file, `${this.file}.1`)
    } catch {
      // Missing file, or a platform that refuses the replacement rename:
      // keep appending (no rotation).
    }
  }
}
