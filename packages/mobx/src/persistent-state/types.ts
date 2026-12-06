/**
 * Ports and shared types for the persistent shared-state layer.
 *
 * The layer is transport and storage agnostic. The default adapters target
 * browser `localStorage`, the `storage` event and `BroadcastChannel`; tests and
 * non-browser hosts inject in-memory implementations.
 */

export const ENVELOPE_MARKER = "mobx-persistent-shared-state"

/** Current envelope wire format. */
export const ENVELOPE_FORMAT = 2

/**
 * Minimal synchronous key/value storage contract, matching the
 * `localStorage` surface used by the default adapter.
 */
export interface KeyValueStorage {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
}

/**
 * Wire envelope stored under the storage key and broadcast to other windows.
 *
 * `rev` is the monotonic revision of the document; it is the authoritative
 * ordering key. `ts` only breaks ties between concurrent commits that share
 * the same revision.
 */
export interface StateEnvelope<T = unknown> {
    /** Stable marker identifying envelopes written by this layer. */
    marker: typeof ENVELOPE_MARKER
    /** Version of the envelope wire format itself. */
    format: number
    /** Version of the payload schema, used by migrations. */
    schemaVersion: number
    /** Monotonic document revision. */
    rev: number
    /** Commit timestamp in epoch milliseconds. */
    ts: number
    /** Id of the store instance that produced the envelope. */
    origin: string
    /** The state document. */
    payload: T
}

export interface SyncMessage<T = unknown> {
    originId: string
    envelope: StateEnvelope<T>
}

/**
 * Cross-window / cross-instance delivery bus. Implementations must deliver
 * messages to every subscribed store except (optionally) the publisher; the
 * store ignores its own messages by `originId` regardless.
 */
export interface SyncBus {
    readonly id: string
    publish(message: SyncMessage): void
    subscribe(listener: (message: SyncMessage) => void): () => void
}

export type LoadStatus = "empty" | "restored" | "migrated" | "corrupt" | "incompatible"

export interface LoadReport {
    status: LoadStatus
    /** Envelope wire format that was read, when recognized. */
    format?: number
    /** Payload schema version that was read. */
    schemaVersion?: number
    /** Human readable reason for non-restored outcomes. */
    reason?: string
}

export interface PersistenceStatusInfo {
    /** Whether the latest write reached storage. */
    saved: boolean
    /** Whether there are local changes waiting to be persisted. */
    dirty: boolean
    /** True when the last write failed because storage quota was exhausted. */
    quotaExceeded: boolean
    /** Last storage error message, if any. */
    lastError: string | null
    /** Epoch ms of the last successful write. */
    lastSavedAt: number | null
}

export type MigrateFn<T> = (raw: unknown, fromSchemaVersion: number) => T

export interface PersistentSharedStateOptions<T> {
    /** Storage key / document name. */
    name: string
    /** State used when no usable stored document exists. */
    initialState: T
    /** Current payload schema version (default 1). */
    schemaVersion?: number
    /**
     * Migrates stored payloads from an older schema version to the current
     * one. Called with the raw payload and its schema version.
     */
    migrate?: MigrateFn<T>
    /** Storage adapter; defaults to a safe `localStorage` adapter. */
    storage?: KeyValueStorage
    /** Sync bus; defaults to a web bus backed by `BroadcastChannel`/storage events. */
    bus?: SyncBus | null
    /** Clock for commit timestamps; defaults to `Date.now`. */
    now?: () => number
    /** Stable id for this store instance; defaults to a random id. */
    originId?: string
    /**
     * Extra legacy storage keys that may be removed to free space when a
     * quota-exceeded write is retried.
     */
    legacyKeys?: string[]
    /** Diagnostics callback when a remote envelope loses the revision race. */
    onStaleMessage?: (info: { remoteRev: number; localRev: number }) => void
    /** Diagnostics callback when a stored document cannot be used. */
    onLoadReport?: (report: LoadReport) => void
}
