export const INVENTORY_PIPELINE_MARKER = "mobx-inventory-pipeline"
export const INVENTORY_PIPELINE_FORMAT = 2
export const INVENTORY_PIPELINE_SCHEMA_VERSION = 2
export const INVENTORY_CHECKPOINT_MARKER = "mobx-inventory-checkpoint"
export const INVENTORY_LEASE_MARKER = "mobx-inventory-lease"

export type InventoryStepState = "pending" | "running" | "completed" | "failed"

export interface InventoryStepRecord {
    id: string
    index: number
    state: InventoryStepState
    attempts: number
    value?: unknown
    defaultValue?: unknown
    error?: string
    startedAt?: number
    completedAt?: number
}

export interface InventoryPipelineDocument {
    id: string
    stageIds: string[]
    records: Record<string, InventoryStepRecord>
    finalValue?: unknown
    complete: boolean
}

export interface InventoryPipelineEnvelope<T = InventoryPipelineDocument> {
    marker: typeof INVENTORY_PIPELINE_MARKER
    format: number
    schemaVersion: number
    revision: number
    updatedAt: number
    writerId: string
    payload: T
}

export interface InventoryCheckpoint {
    marker: typeof INVENTORY_CHECKPOINT_MARKER
    schemaVersion: number
    revision: number
    updatedAt: number
    pipelineId: string
    stepId: string
    record: InventoryStepRecord
}

export interface InventoryLease {
    marker: typeof INVENTORY_LEASE_MARKER
    ownerId: string
    token: string
    expiresAt: number
}

export interface InventoryPipelineStorage {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
}

export interface InventoryStepContext {
    stepId: string
    index: number
    attempt: number
    previous: unknown
    values: Readonly<Record<string, unknown>>
    document: InventoryPipelineDocument
}

export interface InventoryStepDefinition {
    id: string
    label?: string
    timeoutMs?: number
    defaultValue?: unknown
    run?: (context: InventoryStepContext) => unknown | Promise<unknown>
}

export type InventoryStepInput = string | InventoryStepDefinition

export type InventoryLoadStatus =
    | "empty"
    | "restored"
    | "migrated"
    | "repaired"
    | "corrupt"
    | "incompatible"

export interface InventoryLoadReport {
    status: InventoryLoadStatus
    format?: number
    schemaVersion?: number
    reason?: string
    recoveredSteps?: number
}

export type InventoryRunStatus =
    | "completed"
    | "failed"
    | "locked"
    | "conflict"
    | "incompatible"
    | "disposed"

export interface InventoryPipelineRunResult {
    status: InventoryRunStatus
    resumed: boolean
    completedSteps: number
    totalSteps: number
    currentStepId?: string
    nextStepId?: string
    error?: unknown
}

export interface InventoryPipelineViewState {
    status: "idle" | "running" | "completed" | "failed" | "locked" | "conflict"
    revision: number
    complete: boolean
    currentStepId: string | null
    nextStepId: string | null
    completedSteps: number
    totalSteps: number
    lastLoad: InventoryLoadReport
    lastError: string | null
}

export interface InventoryPipelineOptions {
    name: string
    steps: readonly InventoryStepInput[]
    storage?: InventoryPipelineStorage
    originId?: string
    now?: () => number
    schemaVersion?: number
    leaseDurationMs?: number
    defaultStepTimeoutMs?: number
    migrate?: (raw: unknown, fromSchemaVersion: number) => unknown
    onLoadReport?: (report: InventoryLoadReport) => void
}

export interface NormalizedInventoryStep {
    id: string
    label: string
    timeoutMs?: number
    defaultValue?: unknown
    run?: (context: InventoryStepContext) => unknown | Promise<unknown>
}
