import {
    INVENTORY_CHECKPOINT_MARKER,
    INVENTORY_LEASE_MARKER,
    INVENTORY_PIPELINE_FORMAT,
    INVENTORY_PIPELINE_MARKER,
    type InventoryCheckpoint,
    type InventoryLease,
    type InventoryLoadReport,
    type InventoryPipelineDocument,
    type InventoryPipelineEnvelope,
    type InventoryStepRecord,
    type InventoryStepState,
    type NormalizedInventoryStep
} from "./types"
import { isArray } from "../utils/utils"

export interface ParsedInventoryDocument {
    ok: true
    document: InventoryPipelineDocument
    revision: number
    updatedAt: number
    writerId: string
    format: number
    schemaVersion: number
    normalized: boolean
    report: InventoryLoadReport
}

export interface FailedInventoryDocument {
    ok: false
    report: InventoryLoadReport
}

export type InventoryDocumentParseResult = ParsedInventoryDocument | FailedInventoryDocument

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !isArray(value)
}

function finiteNumber(value: unknown, fallback = 0): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function normalizeState(value: unknown): InventoryStepState | undefined {
    if (typeof value !== "string") return undefined
    switch (value) {
        case "pending":
        case "queued":
        case "not_started":
            return "pending"
        case "running":
        case "started":
        case "in_progress":
            return "running"
        case "completed":
        case "complete":
        case "done":
        case "success":
            return "completed"
        case "failed":
        case "error":
            return "failed"
        default:
            return undefined
    }
}

function readValue(raw: Record<string, any>): unknown {
    if ("value" in raw) return raw.value
    if ("result" in raw) return raw.result
    if ("output" in raw) return raw.output
    if ("data" in raw) return raw.data
    return undefined
}

function normalizeStepRecord(
    raw: unknown,
    id: string,
    index: number,
    defaultValue?: unknown
): InventoryStepRecord {
    if (!isRecord(raw)) {
        return { id, index, state: "pending", attempts: 0, defaultValue }
    }

    const value = readValue(raw)
    const state = normalizeState(raw.state ?? raw.status)
    const error =
        typeof raw.error === "string"
            ? raw.error
            : isRecord(raw.error) && typeof raw.error.message === "string"
            ? raw.error.message
            : undefined

    return {
        id,
        index,
        state: state ?? (value !== undefined ? "completed" : error ? "failed" : "pending"),
        attempts: Math.max(0, Math.floor(finiteNumber(raw.attempts ?? raw.tries))),
        value: value !== undefined ? value : defaultValue,
        defaultValue,
        error,
        startedAt:
            typeof raw.startedAt === "number"
                ? raw.startedAt
                : typeof raw.started_at === "number"
                ? raw.started_at
                : undefined,
        completedAt:
            typeof raw.completedAt === "number"
                ? raw.completedAt
                : typeof raw.completed_at === "number"
                ? raw.completed_at
                : undefined
    }
}

function extractFinalValue(raw: Record<string, any>): unknown {
    const candidates = [
        raw.finalValue,
        raw.finalResult,
        raw.finalDifference,
        raw.finalDiff,
        raw.difference,
        raw.diff,
        raw.result,
        isRecord(raw.report) ? raw.report.difference ?? raw.report.diff : undefined
    ]
    return candidates.find(value => value !== undefined)
}

function readStepSource(raw: Record<string, any>): Record<string, unknown> {
    if (isRecord(raw.records)) return raw.records
    if (isRecord(raw.steps)) return raw.steps
    if (isRecord(raw.checkpoints)) return raw.checkpoints
    return {}
}

function collectLegacyStepIds(raw: Record<string, any>): string[] {
    const ids: string[] = []
    const candidates = [raw.stageIds, raw.steps, raw.stages]

    for (const candidate of candidates) {
        if (!isArray(candidate)) continue
        for (const item of candidate) {
            if (typeof item === "string") ids.push(item)
            else if (isRecord(item) && typeof item.id === "string") ids.push(item.id)
        }
    }

    const records = readStepSource(raw)
    for (const id of Object.keys(records)) ids.push(id)
    return ids
}

export function createEmptyInventoryDocument(
    pipelineId: string,
    steps: readonly NormalizedInventoryStep[]
): InventoryPipelineDocument {
    const stageIds: string[] = []
    const records: Record<string, InventoryStepRecord> = {}
    steps.forEach((step, index) => {
        stageIds.push(step.id)
        records[step.id] = {
            id: step.id,
            index,
            state: "pending",
            attempts: 0,
            defaultValue: step.defaultValue
        }
    })
    return { id: pipelineId, stageIds, records, complete: false }
}

export function normalizeInventoryDocument(
    raw: unknown,
    pipelineId: string,
    steps: readonly NormalizedInventoryStep[]
): InventoryPipelineDocument {
    const source = isRecord(raw) ? raw : {}
    const recordsSource = readStepSource(source)
    const legacyIds = collectLegacyStepIds(source)
    const stageIds = steps.map(step => step.id)

    for (const id of legacyIds) {
        if (!stageIds.includes(id)) stageIds.push(id)
    }

    const stepDefaults = new Map(steps.map(step => [step.id, step.defaultValue]))
    const records: Record<string, InventoryStepRecord> = {}
    stageIds.forEach((id, index) => {
        records[id] = normalizeStepRecord(recordsSource[id], id, index, stepDefaults.get(id))
    })

    const complete =
        stageIds.length > 0
            ? stageIds.every(id => records[id].state === "completed")
            : typeof source.complete === "boolean"
            ? source.complete
            : Boolean(source.finished)

    return {
        id: typeof source.id === "string" ? source.id : pipelineId,
        stageIds,
        records,
        finalValue: extractFinalValue(source),
        complete
    }
}

export function serializeInventoryEnvelope(envelope: InventoryPipelineEnvelope): string {
    return JSON.stringify(envelope)
}

export function createInventoryEnvelope(
    payload: InventoryPipelineDocument,
    revision: number,
    updatedAt: number,
    writerId: string,
    schemaVersion: number
): InventoryPipelineEnvelope {
    return {
        marker: INVENTORY_PIPELINE_MARKER,
        format: INVENTORY_PIPELINE_FORMAT,
        schemaVersion,
        revision,
        updatedAt,
        writerId,
        payload
    }
}

export function parseInventoryDocument(
    raw: string | null | undefined,
    pipelineId: string,
    steps: readonly NormalizedInventoryStep[],
    schemaVersion: number,
    migrate?: (raw: unknown, fromSchemaVersion: number) => unknown
): InventoryDocumentParseResult | null {
    if (raw == null) return null

    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        return {
            ok: false,
            report: { status: "corrupt", reason: "stored pipeline is not valid JSON" }
        }
    }

    if (!isRecord(parsed)) {
        return {
            ok: false,
            report: { status: "corrupt", reason: "stored pipeline is not a JSON object" }
        }
    }

    let payload: unknown
    let revision = finiteNumber(parsed.revision ?? parsed.rev)
    let updatedAt = finiteNumber(parsed.updatedAt ?? parsed.ts)
    let writerId =
        typeof parsed.writerId === "string"
            ? parsed.writerId
            : typeof parsed.originId === "string"
            ? parsed.originId
            : typeof parsed.origin === "string"
            ? parsed.origin
            : "legacy"
    let storedSchemaVersion = finiteNumber(
        parsed.schemaVersion ?? parsed.version,
        parsed.marker === INVENTORY_PIPELINE_MARKER ? schemaVersion : 0
    )
    let format = finiteNumber(parsed.format, 1)
    let normalized: boolean

    if (parsed.marker === INVENTORY_PIPELINE_MARKER) {
        if (format > INVENTORY_PIPELINE_FORMAT) {
            return {
                ok: false,
                report: {
                    status: "incompatible",
                    format,
                    reason: `pipeline format ${format} is newer than supported ${INVENTORY_PIPELINE_FORMAT}`
                }
            }
        }
        payload = parsed.payload
        normalized = format < INVENTORY_PIPELINE_FORMAT
    } else if (
        parsed.kind === "mobx-inventory-pipeline" ||
        parsed.kind === "mobx-inventory-pipeline-v1"
    ) {
        payload = parsed.data ?? parsed.payload
        format = 1
        normalized = true
    } else {
        payload = parsed.data ?? parsed.payload ?? parsed
        normalized = true
    }

    if (storedSchemaVersion > schemaVersion) {
        return {
            ok: false,
            report: {
                status: "incompatible",
                format,
                schemaVersion: storedSchemaVersion,
                reason: `pipeline schema ${storedSchemaVersion} is newer than supported ${schemaVersion}`
            }
        }
    }

    if (storedSchemaVersion < schemaVersion && migrate) {
        try {
            payload = migrate(payload, storedSchemaVersion)
        } catch (error) {
            return {
                ok: false,
                report: {
                    status: "corrupt",
                    reason: error instanceof Error ? error.message : String(error)
                }
            }
        }
    }

    return {
        ok: true,
        document: normalizeInventoryDocument(payload, pipelineId, steps),
        revision,
        updatedAt,
        writerId,
        format,
        schemaVersion: storedSchemaVersion,
        normalized: normalized || storedSchemaVersion < schemaVersion,
        report: {
            status: normalized || storedSchemaVersion < schemaVersion ? "migrated" : "restored",
            format,
            schemaVersion: storedSchemaVersion
        }
    }
}

export function parseInventoryCheckpoint(
    raw: string | null,
    pipelineId: string,
    stepId: string
): InventoryCheckpoint | null {
    if (raw == null) return null
    try {
        const parsed = JSON.parse(raw)
        if (
            !isRecord(parsed) ||
            parsed.marker !== INVENTORY_CHECKPOINT_MARKER ||
            parsed.pipelineId !== pipelineId ||
            parsed.stepId !== stepId ||
            !isRecord(parsed.record)
        ) {
            return null
        }
        return parsed as InventoryCheckpoint
    } catch {
        return null
    }
}

export function parseInventoryLease(raw: string | null): InventoryLease | null {
    if (raw == null) return null
    try {
        const parsed = JSON.parse(raw)
        if (
            !isRecord(parsed) ||
            parsed.marker !== INVENTORY_LEASE_MARKER ||
            typeof parsed.ownerId !== "string" ||
            typeof parsed.token !== "string" ||
            typeof parsed.expiresAt !== "number"
        ) {
            return null
        }
        return parsed as InventoryLease
    } catch {
        return null
    }
}
