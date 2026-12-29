/**
 * Structural bridge to the host-owned model selection introduced in DSH 0.2.2.
 *
 * `agent.model.select()` is the only supported way for a plugin to change the
 * model of an upcoming step: the loop snapshots `agent.model.current()` before
 * step preparation and rejects provider/model changes made later in
 * `agent/request`. Older hosts in this package's peer range (0.1.x, 0.2.1
 * releases without `agent.model`) have no such handle, so the capability is
 * detected at runtime instead of importing a type those versions lack.
 */

import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'

/** Complete provider/model/optional-effort choice for the next model step. */
export interface ModelSelectionLike {
  provider: string
  model: string
  reasoningEffort?: LlmCallConfig['reasoningEffort']
}

/** The part of a host Agent handle used for failover on DSH >= 0.2.2. */
export interface SelectableAgent {
  model?: {
    select(selection: Readonly<ModelSelectionLike>): void
  }
}

/** The agent's model selector, or `undefined` on hosts that have none. */
export function modelSelectorOf(agent: unknown): NonNullable<SelectableAgent['model']> | undefined {
  const model = (agent as SelectableAgent | null | undefined)?.model
  return model != null && typeof model.select === 'function' ? model : undefined
}

/**
 * Build the host selection for a routed failover config. An absent effort stays
 * absent (adapter default); it is never filled in with the failed channel's.
 */
export function selectionOf(config: LlmCallConfig): ModelSelectionLike {
  return {
    provider: config.provider,
    model: config.model,
    ...(config.reasoningEffort !== undefined ? { reasoningEffort: config.reasoningEffort } : {}),
  }
}
