import { observable, runInAction, toJS, type IObservableValue } from "../internal"
import { createEnvelope, parseStoredValue, serializeEnvelope } from "./envelope"
import { createDefaultStorage, isQuotaError, type KeyValueStorage } from "./storage"
import { createDefaultSyncBus, WebSyncBus } from "./sync-bus"
import type {
    LoadReport,
    PersistenceStatusInfo,
    PersistentSharedStateOptions,
    StateEnvelope,
    SyncBus,
    SyncMessage
} from "./types"

function createOriginId(): string {
    return `store-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message
    return String(error)
}

/**
 * A MobX-observable document that is:
 *
 * - restored synchronously from a versioned storage envelope on construction
 *   (cold start never falls back to defaults when a usable document exists);
 * - kept in sync across windows/instances through a revision-ordered bus, so
 *   a late stale envelope can never overwrite a newer document;
 * - migrated through a version chain and tolerant of legacy/corrupt shapes;
 * - resilient to storage failures: quota errors never throw into the UI, the
 *   in-memory document stays authoritative and later writes catch up.
 */
export class PersistentSharedState<T> {
    readonly name: string
    readonly originId: string
    readonly schemaVersion: number

    /** Reactive persistence/diagnostics status. */
    readonly status: PersistenceStatusInfo = observable<PersistenceStatusInfo>({
        saved: true,
        dirty: false,
        quotaExceeded: false,
        lastError: null,
        lastSavedAt: null
    })

    private readonly options: PersistentSharedStateOptions<T>
    private readonly storage: KeyValueStorage
    private readonly bus: SyncBus | null
    private readonly ownsBus: boolean
    private readonly unsubscribeBus: () => void
    private readonly box: IObservableValue<T>

    private revision = 0
    private timestamp = 0
    private lastEnvelope: StateEnvelope<T> | null = null
    private disposed = false

    constructor(options: PersistentSharedStateOptions<T>) {
        this.options = options
        this.name = options.name
        this.originId = options.originId ?? createOriginId()
        this.schemaVersion = options.schemaVersion ?? 1
        this.storage = options.storage ?? createDefaultStorage()
        this.ownsBus = options.bus === undefined
        this.bus = options.bus === undefined ? createDefaultSyncBus(options.name) : options.bus

        this.unsubscribeBus = this.bus
            ? this.bus.subscribe((message: SyncMessage) =>
                  this.handleRemoteMessage(message as SyncMessage<T>)
              )
            : () => {}

        const hydrated = this.loadFromStorage()
        this.box = observable.box<T>(hydrated.state)
        this.revision = hydrated.rev
        this.timestamp = hydrated.ts

        if (hydrated.report.status !== "empty") {
            runInAction(() => {
                this.status.lastSavedAt =
                    hydrated.report.status === "corrupt" ? null : this.timestamp || null
            })
        }
        options.onLoadReport?.(hydrated.report)
    }

    /** The current observable document; read inside MobX reactive contexts. */
    get state(): T {
        return this.box.get()
    }

    /** Monotonic revision of the current document. */
    get rev(): number {
        return this.revision
    }

    /** Timestamp of the last local or applied remote commit. */
    get updatedAt(): number {
        return this.timestamp
    }

    /**
     * Mutates the observable document inside an action and immediately
     * persists + broadcasts a new revision.
     */
    update(mutator: (draft: T) => void): void {
        if (this.disposed) return
        runInAction(() => mutator(this.box.get()))
        this.commit()
    }

    /**
     * Persists and broadcasts the current document as a new revision. Called
     * by facades that mutate the document through their own actions.
     */
    commit(): void {
        if (this.disposed) return
        this.revision += 1
        this.timestamp = this.options.now ? this.options.now() : Date.now()
        const envelope = this.buildEnvelope(this.state)
        this.lastEnvelope = envelope
        this.writeEnvelope(envelope)
        this.bus?.publish({ originId: this.originId, envelope })
    }

    /**
     * Retries the last persisted envelope. Never throws; returns whether the
     * write landed. Used after a quota/transient failure so the next attempt
     * can catch the durable copy up.
     */
    flush(): boolean {
        if (this.disposed || !this.lastEnvelope) return true
        return this.writeEnvelope(this.lastEnvelope)
    }

    /**
     * Re-reads storage and applies a newer document (warm-up / preload).
     * A local document at the same or higher revision is never reset to a
     * default or an older stored value.
     */
    prewarm(): LoadReport {
        const raw = this.readStorageRaw()
        const parsed = parseStoredValue(raw)
        if (parsed === null) {
            return { status: "empty" }
        }
        if (!parsed.ok) {
            this.options.onLoadReport?.(parsed.report)
            return parsed.report
        }
        const envelope = parsed.envelope
        const isNewer =
            envelope.rev > this.revision ||
            (envelope.rev === this.revision && envelope.ts > this.timestamp)
        if (!isNewer) {
            return {
                status: "restored",
                format: envelope.format,
                schemaVersion: envelope.schemaVersion
            }
        }
        try {
            const payload = this.migratePayload(envelope)
            runInAction(() => this.box.set(payload))
            this.revision = envelope.rev
            this.timestamp = envelope.ts
            const report: LoadReport = {
                status: parsed.normalized ? "migrated" : "restored",
                format: envelope.format,
                schemaVersion: envelope.schemaVersion
            }
            this.options.onLoadReport?.(report)
            return report
        } catch (error) {
            const report: LoadReport = { status: "corrupt", reason: errorMessage(error) }
            this.options.onLoadReport?.(report)
            return report
        }
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        this.unsubscribeBus()
        if (this.ownsBus && this.bus instanceof WebSyncBus) {
            this.bus.dispose()
        }
    }

    private buildEnvelope(payload: T): StateEnvelope<T> {
        return createEnvelope<T>({
            // Snapshot the document so each revision envelope is immutable; a
            // delayed/stale message can never carry the newer live state.
            payload: toJS(payload),
            schemaVersion: this.schemaVersion,
            rev: this.revision,
            ts: this.timestamp,
            origin: this.originId
        })
    }

    private readStorageRaw(): string | null {
        try {
            return this.storage.getItem(this.name)
        } catch {
            return null
        }
    }

    private migratePayload(envelope: StateEnvelope, forceMigrate = false): T {
        let payload = envelope.payload as T
        const needsVersionMigration = envelope.schemaVersion < this.schemaVersion
        if (needsVersionMigration || forceMigrate) {
            if (this.options.migrate) {
                payload = this.options.migrate(envelope.payload, envelope.schemaVersion)
            } else if (needsVersionMigration) {
                throw new Error(
                    `stored schema version ${envelope.schemaVersion} is older than ${this.schemaVersion} and no migrate function was provided`
                )
            }
        }
        return payload
    }

    private loadFromStorage(): { state: T; rev: number; ts: number; report: LoadReport } {
        const raw = this.readStorageRaw()
        const parsed = parseStoredValue(raw)

        if (parsed === null) {
            return { state: this.options.initialState, rev: 0, ts: 0, report: { status: "empty" } }
        }

        if (!parsed.ok) {
            if (parsed.report.status === "corrupt") {
                // Drop the unusable copy so it cannot keep blocking reads, and
                // replace it with a fresh usable document.
                try {
                    this.storage.removeItem(this.name)
                } catch {
                    // best effort
                }
                const fresh = this.buildEnvelope(this.options.initialState)
                this.writeEnvelope(fresh)
            }
            return {
                state: this.options.initialState,
                rev: 0,
                ts: 0,
                report: parsed.report
            }
        }

        try {
            // Legacy wire/raw shapes are normalized through the migrator even
            // when their embedded version number coincides with the current
            // schema version, because their field vocabulary is older.
            const payload = this.migratePayload(parsed.envelope, parsed.normalized)
            return {
                state: payload,
                rev: parsed.envelope.rev,
                ts: parsed.envelope.ts,
                report: {
                    status: parsed.normalized ? "migrated" : "restored",
                    format: parsed.envelope.format,
                    schemaVersion: parsed.envelope.schemaVersion
                }
            }
        } catch (error) {
            const report: LoadReport = { status: "corrupt", reason: errorMessage(error) }
            try {
                this.storage.removeItem(this.name)
            } catch {
                // best effort
            }
            const fresh = this.buildEnvelope(this.options.initialState)
            this.writeEnvelope(fresh)
            return { state: this.options.initialState, rev: 0, ts: 0, report }
        }
    }

    private handleRemoteMessage(message: SyncMessage<T>): void {
        if (this.disposed || !message || message.originId === this.originId) return
        const envelope = message.envelope as StateEnvelope<T>
        if (!envelope || typeof envelope.rev !== "number" || !envelope.payload) return

        const isNewer =
            envelope.rev > this.revision ||
            (envelope.rev === this.revision && envelope.ts > this.timestamp)
        if (!isNewer) {
            this.options.onStaleMessage?.({ remoteRev: envelope.rev, localRev: this.revision })
            return
        }

        let payload: T
        try {
            payload = this.migratePayload(envelope as StateEnvelope)
        } catch {
            // An unmigratable remote document must not replace the local one.
            return
        }
        runInAction(() => this.box.set(payload))
        this.revision = envelope.rev
        this.timestamp = envelope.ts
        runInAction(() => {
            this.status.dirty = false
            this.status.saved = true
            this.status.quotaExceeded = false
            this.status.lastError = null
        })
    }

    private markSaved(): void {
        runInAction(() => {
            this.status.saved = true
            this.status.dirty = false
            this.status.quotaExceeded = false
            this.status.lastError = null
            this.status.lastSavedAt = this.options.now ? this.options.now() : Date.now()
        })
    }

    /**
     * Writes the envelope, classifying failures. On quota exhaustion it evicts
     * configured legacy keys once and retries; every failure is contained and
     * leaves the in-memory document intact for a later `flush`/commit.
     */
    private writeEnvelope(envelope: StateEnvelope<T>): boolean {
        const text = serializeEnvelope(envelope)
        try {
            this.storage.setItem(this.name, text)
            this.markSaved()
            return true
        } catch (error) {
            const quota = isQuotaError(error)
            runInAction(() => {
                this.status.saved = false
                this.status.dirty = true
                this.status.quotaExceeded = quota
                this.status.lastError = errorMessage(error)
            })

            if (quota) {
                for (const legacyKey of this.options.legacyKeys ?? []) {
                    if (!legacyKey || legacyKey === this.name) continue
                    try {
                        this.storage.removeItem(legacyKey)
                    } catch {
                        // best effort
                    }
                }
                try {
                    this.storage.setItem(this.name, text)
                    this.markSaved()
                    return true
                } catch (retryError) {
                    runInAction(() => {
                        this.status.lastError = errorMessage(retryError)
                    })
                }
            }
            return false
        }
    }
}

/** Factory for {@link PersistentSharedState}. */
export function createPersistentSharedState<T>(
    options: PersistentSharedStateOptions<T>
): PersistentSharedState<T> {
    return new PersistentSharedState<T>(options)
}
