import { ENVELOPE_FORMAT, ENVELOPE_MARKER, type LoadReport, type StateEnvelope } from "./types"
import { isArray } from "../utils/utils"

export interface ParsedStoredDocument {
    ok: true
    envelope: StateEnvelope
    /** True when the bytes used a legacy wire shape and were normalized. */
    normalized: boolean
}

export interface FailedStoredDocument {
    ok: false
    report: LoadReport
}

export type ParsedStoredValue = ParsedStoredDocument | FailedStoredDocument

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !isArray(value)
}

/**
 * Builds the current envelope for a state document.
 */
export function createEnvelope<T>(params: {
    payload: T
    schemaVersion: number
    rev: number
    ts: number
    origin: string
}): StateEnvelope<T> {
    return {
        marker: ENVELOPE_MARKER,
        format: ENVELOPE_FORMAT,
        schemaVersion: params.schemaVersion,
        rev: params.rev,
        ts: params.ts,
        origin: params.origin,
        payload: params.payload
    }
}

export function serializeEnvelope(envelope: StateEnvelope): string {
    return JSON.stringify(envelope)
}

/**
 * Recognizes every storage shape this layer may encounter:
 *
 * - the current marker envelope (format 2);
 * - the previous wire envelope (`kind: "mobx-shared-state"`, fields
 *   `version/revision/updatedAt/originId/data`, wire format 1);
 * - a bare JSON state document left by an even older build (schema version 0,
 *   handed to the configured `migrate` function).
 *
 * Unparseable JSON, structurally invalid documents and newer wire formats are
 * reported as failures instead of throwing, so the board can fall back to a
 * usable default state.
 */
export function parseStoredValue(raw: string | null | undefined): ParsedStoredValue | null {
    if (raw == null) return null

    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        return {
            ok: false,
            report: { status: "corrupt", reason: "stored value is not valid JSON" }
        }
    }

    if (!isRecord(parsed)) {
        return {
            ok: false,
            report: { status: "corrupt", reason: "stored value is not a JSON object" }
        }
    }

    // Current envelope.
    if (parsed.marker === ENVELOPE_MARKER) {
        const format = typeof parsed.format === "number" ? parsed.format : ENVELOPE_FORMAT
        if (format > ENVELOPE_FORMAT) {
            return {
                ok: false,
                report: {
                    status: "incompatible",
                    format,
                    reason: `envelope format ${format} is newer than supported ${ENVELOPE_FORMAT}`
                }
            }
        }
        if (!isRecord(parsed.payload) && parsed.payload !== null) {
            return {
                ok: false,
                report: { status: "corrupt", format, reason: "envelope payload is invalid" }
            }
        }
        return {
            ok: true,
            normalized: format < ENVELOPE_FORMAT,
            envelope: {
                marker: ENVELOPE_MARKER,
                format: ENVELOPE_FORMAT,
                schemaVersion: typeof parsed.schemaVersion === "number" ? parsed.schemaVersion : 1,
                rev: typeof parsed.rev === "number" && Number.isFinite(parsed.rev) ? parsed.rev : 0,
                ts: typeof parsed.ts === "number" ? parsed.ts : 0,
                origin: typeof parsed.origin === "string" ? parsed.origin : "legacy",
                payload: parsed.payload as StateEnvelope["payload"]
            }
        }
    }

    // Previous wire format: { kind: "mobx-shared-state", version, revision,
    // updatedAt, originId, data }.
    if (parsed.kind === "mobx-shared-state" || parsed.kind === "mobx-shared-state-v1") {
        if (!("data" in parsed)) {
            return {
                ok: false,
                report: { status: "corrupt", format: 1, reason: "legacy envelope missing data" }
            }
        }
        return {
            ok: true,
            normalized: true,
            envelope: {
                marker: ENVELOPE_MARKER,
                format: ENVELOPE_FORMAT,
                schemaVersion: typeof parsed.version === "number" ? parsed.version : 1,
                rev: typeof parsed.revision === "number" ? parsed.revision : 0,
                ts: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
                origin: typeof parsed.originId === "string" ? parsed.originId : "legacy-v1",
                payload: parsed.data as StateEnvelope["payload"]
            }
        }
    }

    // Bare state document from an older build: route through migrations as
    // schema version 0. Arrays are accepted as raw documents too (a board
    // could legitimately store a list).
    return {
        ok: true,
        normalized: true,
        envelope: {
            marker: ENVELOPE_MARKER,
            format: ENVELOPE_FORMAT,
            schemaVersion: 0,
            rev: 0,
            ts: 0,
            origin: "raw",
            payload: parsed as StateEnvelope["payload"]
        }
    }
}
