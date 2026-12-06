import { assign, IObservableValue, observable, runInAction, toJS } from "../internal"
import {
    createEmptyInventoryDocument,
    createInventoryEnvelope,
    normalizeInventoryDocument,
    parseInventoryCheckpoint,
    parseInventoryDocument,
    parseInventoryLease,
    serializeInventoryEnvelope
} from "./document"
import { createDefaultPipelineStorage, isPipelineQuotaError } from "./storage"
import {
    INVENTORY_CHECKPOINT_MARKER,
    INVENTORY_LEASE_MARKER,
    INVENTORY_PIPELINE_SCHEMA_VERSION,
    type InventoryCheckpoint,
    type InventoryLease,
    type InventoryLoadReport,
    type InventoryPipelineDocument,
    type InventoryPipelineEnvelope,
    type InventoryPipelineOptions,
    type InventoryPipelineRunResult,
    type InventoryPipelineStorage,
    type InventoryPipelineViewState,
    type InventoryStepContext,
    type InventoryStepDefinition,
    type InventoryStepInput,
    type InventoryStepRecord,
    type NormalizedInventoryStep
} from "./types"

export class InventoryStepTimeoutError extends Error {
    constructor(public readonly stepId: string, public readonly timeoutMs: number) {
        super(`Inventory step '${stepId}' timed out after ${timeoutMs}ms`)
        Object.setPrototypeOf(this, new.target.prototype)
        this.name = "InventoryStepTimeoutError"
    }
}

interface LoadedInventoryDocument {
    document: InventoryPipelineDocument
    revision: number
    updatedAt: number
    writerId: string
    report: InventoryLoadReport
    incompatible: boolean
}

type CommitOutcome = "saved" | "dirty" | "conflict"

function createWriterId(): string {
    return `inventory-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function createLeaseToken(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

function normalizeSteps(steps: readonly InventoryStepInput[]): NormalizedInventoryStep[] {
    const seen = new Set<string>()
    return steps.map(step => {
        const definition: InventoryStepDefinition = typeof step === "string" ? { id: step } : step
        if (!definition.id) throw new Error("Inventory pipeline steps need a non-empty id")
        if (seen.has(definition.id)) {
            throw new Error(`Duplicate inventory pipeline step '${definition.id}'`)
        }
        seen.add(definition.id)
        return {
            id: definition.id,
            label: definition.label ?? definition.id,
            timeoutMs: definition.timeoutMs,
            defaultValue: definition.defaultValue,
            run: definition.run
        }
    })
}

function timeout<T>(value: Promise<T>, timeoutMs: number, stepId: string): Promise<T> {
    if (!(timeoutMs > 0)) return value
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new InventoryStepTimeoutError(stepId, timeoutMs)),
            timeoutMs
        )
        value.then(
            result => {
                clearTimeout(timer)
                resolve(result)
            },
            error => {
                clearTimeout(timer)
                reject(error)
            }
        )
    })
}

export class PersistentInventoryPipeline {
    readonly name: string
    readonly pipelineId: string
    readonly writerId: string
    readonly state: InventoryPipelineViewState

    private readonly storage: InventoryPipelineStorage
    private readonly steps: NormalizedInventoryStep[]
    private readonly schemaVersion: number
    private readonly leaseDurationMs: number
    private readonly defaultStepTimeoutMs?: number
    private readonly now: () => number
    private readonly migrate?: (raw: unknown, fromSchemaVersion: number) => unknown
    private readonly onLoadReport?: (report: InventoryLoadReport) => void
    private readonly documentBox: IObservableValue<InventoryPipelineDocument>

    private revisionValue_: number
    private updatedAt: number
    private baseWriterId: string
    private pendingEnvelope: InventoryPipelineEnvelope | null = null
    private pendingCheckpointStepIds = new Set<string>()
    private leaseToken: string | null = null
    private leaseTimer: ReturnType<typeof setInterval> | null = null
    private leaseLost = false
    private running = false
    private disposed = false
    private incompatible = false
    private dirty = false
    private lastLoad: InventoryLoadReport

    constructor(options: InventoryPipelineOptions) {
        if (!options.name) throw new Error("Inventory pipeline needs a storage name")
        this.name = options.name
        this.pipelineId = options.name
        this.writerId = options.originId ?? createWriterId()
        this.storage = options.storage ?? createDefaultPipelineStorage()
        this.steps = normalizeSteps(options.steps)
        this.schemaVersion = options.schemaVersion ?? INVENTORY_PIPELINE_SCHEMA_VERSION
        this.leaseDurationMs = Math.max(100, options.leaseDurationMs ?? 30000)
        this.defaultStepTimeoutMs = options.defaultStepTimeoutMs
        this.now = options.now ?? (() => Date.now())
        this.migrate = options.migrate
        this.onLoadReport = options.onLoadReport

        const loaded = this.loadFromStorage()
        this.documentBox = observable.box(loaded.document, {
            name: `${this.name}-inventory-document`,
            deep: true
        })
        this.revisionValue_ = loaded.revision
        this.updatedAt = loaded.updatedAt
        this.baseWriterId = loaded.writerId
        this.incompatible = loaded.incompatible
        this.lastLoad = loaded.report
        this.state = observable<InventoryPipelineViewState>({
            status: loaded.report.status === "incompatible" ? "failed" : "idle",
            revision: this.revisionValue_,
            complete: loaded.document.complete,
            currentStepId: this.currentStepId(),
            nextStepId: this.nextStepId(),
            completedSteps: this.completedStepCount(),
            totalSteps: this.steps.length,
            lastLoad: loaded.report,
            lastError:
                loaded.report.status === "corrupt" || loaded.report.status === "incompatible"
                    ? loaded.report.reason ?? null
                    : null
        })
        this.onLoadReport?.(loaded.report)
    }

    get document(): InventoryPipelineDocument {
        return this.documentBox.get()
    }

    get revision(): number {
        return this.revisionValue_
    }

    get isDirty(): boolean {
        return this.dirty
    }

    getStep(stepId: string): InventoryStepRecord | undefined {
        return this.document.records[stepId]
    }

    getProgress(): {
        completedSteps: number
        totalSteps: number
        nextStepId: string | null
        currentStepId: string | null
    } {
        return {
            completedSteps: this.completedStepCount(),
            totalSteps: this.steps.length,
            nextStepId: this.nextStepId(),
            currentStepId: this.currentStepId()
        }
    }

    prewarm(): InventoryLoadReport {
        const loaded = this.loadFromStorage()
        const newer =
            loaded.revision > this.revisionValue_ ||
            (loaded.revision === this.revisionValue_ && loaded.updatedAt > this.updatedAt)
        if (!loaded.incompatible && newer && !this.dirty && !this.running) {
            this.applyLoadedDocument(loaded)
        }
        this.lastLoad = loaded.report
        this.syncView()
        this.onLoadReport?.(loaded.report)
        return loaded.report
    }

    repair(): InventoryLoadReport {
        const loaded = this.loadFromStorage()
        if (!this.running && !loaded.incompatible) {
            this.applyLoadedDocument(loaded)
        }
        this.lastLoad = loaded.report
        this.syncView()
        this.onLoadReport?.(loaded.report)
        return loaded.report
    }

    flush(): boolean {
        if (this.disposed) return true
        if (!this.pendingEnvelope || !this.dirty) return !this.dirty

        const current = this.parseStoredDocument()
        if (
            current?.ok &&
            (current.revision > this.pendingEnvelope.revision ||
                (current.revision === this.pendingEnvelope.revision &&
                    current.writerId !== this.writerId &&
                    current.writerId !== this.baseWriterId))
        ) {
            this.lastLoad = {
                status: "corrupt",
                reason: "another writer advanced the pipeline before flush"
            }
            return false
        }

        const saved = this.writeEnvelope(this.pendingEnvelope)
        if (saved) {
            this.baseWriterId = this.writerId
            this.dirty = false
            this.pendingCheckpointStepIds.forEach(stepId => this.writeCheckpoint(stepId))
            this.pendingCheckpointStepIds.clear()
            this.syncView()
        }
        return saved
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        if (this.running) {
            this.releaseLease()
        }
    }

    async run(): Promise<InventoryPipelineRunResult> {
        if (this.disposed) {
            return this.runResult("disposed")
        }
        if (this.running) {
            return this.runResult("locked")
        }
        if (this.incompatible) {
            return this.runResult("incompatible")
        }

        this.running = true
        this.leaseLost = false
        this.syncView({ status: "running", lastError: null })

        let status: InventoryPipelineRunResult["status"] = "completed"
        let error: unknown
        let resumed = this.completedStepCount() > 0

        try {
            this.refreshBeforeRun()
            if (this.incompatible) {
                status = "incompatible"
                return this.runResult(status)
            }

            if (!this.acquireLease()) {
                status = "locked"
                return this.runResult(status)
            }

            this.startLeaseHeartbeat()

            for (const step of this.steps) {
                if (this.leaseLost) {
                    status = "conflict"
                    break
                }

                const record = this.document.records[step.id]
                if (record.state === "completed") {
                    resumed = true
                    continue
                }

                record.state = "running"
                record.attempts += 1
                record.startedAt = this.now()
                record.completedAt = undefined
                record.error = undefined
                this.syncView()

                const started = this.commit(step.id)
                if (started === "conflict") {
                    status = "conflict"
                    break
                }
                if (started === "dirty") {
                    status = "failed"
                    error = new Error("unable to persist inventory progress")
                    break
                }

                try {
                    const value = await this.invokeStep(step, record.attempts)
                    record.state = "completed"
                    record.value = toJS(value)
                    record.completedAt = this.now()
                    record.error = undefined
                } catch (stepError) {
                    record.state = "failed"
                    record.error = errorMessage(stepError)
                    record.completedAt = undefined
                    error = stepError
                    const persisted = this.commit(step.id)
                    status = persisted === "conflict" ? "conflict" : "failed"
                    if (persisted === "dirty") {
                        error = new Error("unable to persist inventory failure state")
                    }
                    break
                }

                const allCompleted = this.allStepsCompleted()
                this.document.complete = allCompleted
                if (allCompleted) {
                    this.document.finalValue = record.value
                }

                const persisted = this.commit(step.id)
                if (persisted === "conflict") {
                    status = "conflict"
                    break
                }
                if (persisted === "dirty") {
                    status = "failed"
                    error = new Error("unable to persist inventory progress")
                    break
                }
            }

            if (status === "completed") {
                const alreadyComplete = this.document.complete
                this.document.complete = this.allStepsCompleted()
                if (this.document.complete && this.steps.length > 0) {
                    const finalStep = this.steps[this.steps.length - 1]
                    this.document.finalValue = this.document.records[finalStep.id]?.value
                }
                if (!alreadyComplete) {
                    const persisted = this.commit()
                    if (persisted === "conflict") status = "conflict"
                    else if (persisted === "dirty") {
                        status = "failed"
                        error = new Error("unable to persist inventory completion")
                    }
                }
                if (status === "completed" && this.dirty && !this.flush()) {
                    status = "failed"
                    error = new Error("unable to flush inventory progress")
                }
            }
        } catch (runError) {
            status = "failed"
            error = runError
        } finally {
            this.releaseLease()
            this.running = false
            this.syncView({
                status:
                    status === "completed"
                        ? "completed"
                        : status === "locked"
                        ? "locked"
                        : status === "conflict"
                        ? "conflict"
                        : "failed",
                lastError: error ? errorMessage(error) : null
            })
        }

        return this.runResult(status, error, resumed)
    }

    private parseStoredDocument() {
        let raw: string | null
        try {
            raw = this.storage.getItem(this.name)
        } catch {
            raw = null
        }
        return parseInventoryDocument(
            raw,
            this.pipelineId,
            this.steps,
            this.schemaVersion,
            this.migrate
        )
    }

    private loadFromStorage(): LoadedInventoryDocument {
        const parsed = this.parseStoredDocument()

        if (parsed === null) {
            return {
                document: createEmptyInventoryDocument(this.pipelineId, this.steps),
                revision: 0,
                updatedAt: 0,
                writerId: "empty",
                report: { status: "empty" },
                incompatible: false
            }
        }

        if (parsed.ok) {
            return {
                document: parsed.document,
                revision: parsed.revision,
                updatedAt: parsed.updatedAt,
                writerId: parsed.writerId,
                report: parsed.report,
                incompatible: false
            }
        }

        if (parsed.report.status === "incompatible") {
            return {
                document: createEmptyInventoryDocument(this.pipelineId, this.steps),
                revision: 0,
                updatedAt: 0,
                writerId: "incompatible",
                report: parsed.report,
                incompatible: true
            }
        }

        const raw = this.safeGet(this.name)
        if (raw != null) {
            try {
                this.storage.setItem(`${this.name}:quarantine`, raw)
            } catch {
                // Best effort only.
            }
        }

        const recovered = this.recoverFromCheckpoints(raw)
        if (recovered) {
            const revision = recovered.revision + 1
            const envelope = createInventoryEnvelope(
                recovered.document,
                revision,
                this.now(),
                this.writerId,
                this.schemaVersion
            )
            this.writeEnvelope(envelope)
            return {
                document: recovered.document,
                revision,
                updatedAt: envelope.updatedAt,
                writerId: this.writerId,
                report: {
                    status: "repaired",
                    schemaVersion: this.schemaVersion,
                    reason: parsed.report.reason,
                    recoveredSteps: recovered.recoveredSteps
                },
                incompatible: false
            }
        }

        const fresh = createEmptyInventoryDocument(this.pipelineId, this.steps)
        const revision = Math.max(1, this.recoveredRevisionFromRaw(raw))
        const envelope = createInventoryEnvelope(
            fresh,
            revision,
            this.now(),
            this.writerId,
            this.schemaVersion
        )
        this.writeEnvelope(envelope)
        return {
            document: fresh,
            revision,
            updatedAt: envelope.updatedAt,
            writerId: this.writerId,
            report: {
                status: "corrupt",
                reason: parsed.report.reason,
                schemaVersion: this.schemaVersion
            },
            incompatible: false
        }
    }

    private recoverFromCheckpoints(corruptRaw: string | null): {
        document: InventoryPipelineDocument
        revision: number
        recoveredSteps: number
    } | null {
        const records: Record<string, unknown> = {}
        let revision = this.recoveredRevisionFromRaw(corruptRaw)
        let recoveredSteps = 0

        for (const step of this.steps) {
            const checkpoint = parseInventoryCheckpoint(
                this.safeGet(this.checkpointKey(step.id)),
                this.pipelineId,
                step.id
            )
            if (!checkpoint) continue
            revision = Math.max(revision, checkpoint.revision)
            records[step.id] = checkpoint.record
            recoveredSteps += 1
        }

        if (recoveredSteps === 0) return null

        const document = normalizeInventoryDocument(
            {
                id: this.pipelineId,
                stageIds: this.steps.map(step => step.id),
                records,
                complete: this.steps.every(step => records[step.id] !== undefined)
            },
            this.pipelineId,
            this.steps
        )
        if (this.steps.length > 0) {
            const last = document.records[this.steps[this.steps.length - 1].id]
            if (last.state === "completed") document.finalValue = last.value
        }

        return { document, revision, recoveredSteps }
    }

    private recoveredRevisionFromRaw(raw: string | null): number {
        if (raw == null) return 0
        const match = raw.match(/"(?:revision|rev)"\s*:\s*(\d+)/)
        return match ? Number(match[1]) : 0
    }

    private refreshBeforeRun(): void {
        const loaded = this.loadFromStorage()
        if (!loaded.incompatible && loaded.revision > this.revisionValue_) {
            this.applyLoadedDocument(loaded)
        }
        this.lastLoad = loaded.report
    }

    private applyLoadedDocument(loaded: LoadedInventoryDocument): void {
        runInAction(() => {
            this.documentBox.set(loaded.document)
        })
        this.revisionValue_ = loaded.revision
        this.updatedAt = loaded.updatedAt
        this.baseWriterId = loaded.writerId
        this.incompatible = loaded.incompatible
        this.pendingEnvelope = null
        this.pendingCheckpointStepIds.clear()
        this.dirty = false
    }

    private async invokeStep(step: NormalizedInventoryStep, attempt: number): Promise<unknown> {
        if (!step.run) return step.defaultValue

        const previousIndex = stepIndex(this.steps, step.id) - 1
        const previousStep = previousIndex >= 0 ? this.steps[previousIndex] : undefined
        const previousRecord = previousStep ? this.document.records[previousStep.id] : undefined
        const values: Record<string, unknown> = {}
        for (const candidate of this.steps) {
            const record = this.document.records[candidate.id]
            if (record.state === "completed") values[candidate.id] = record.value
        }

        const context: InventoryStepContext = {
            stepId: step.id,
            index: stepIndex(this.steps, step.id),
            attempt,
            previous: previousRecord?.state === "completed" ? previousRecord.value : undefined,
            values,
            document: toJS(this.document)
        }

        const timeoutMs = step.timeoutMs ?? this.defaultStepTimeoutMs
        return timeout(Promise.resolve(step.run(context)), timeoutMs ?? 0, step.id)
    }

    private commit(stepId?: string): CommitOutcome {
        if (this.disposed) return "conflict"
        if (!this.verifyLease()) {
            this.leaseLost = true
            return "conflict"
        }

        const current = this.parseStoredDocument()
        if (
            current?.ok &&
            (current.revision > this.revisionValue_ ||
                (current.revision === this.revisionValue_ &&
                    current.writerId !== this.writerId &&
                    current.writerId !== this.baseWriterId))
        ) {
            this.leaseLost = true
            return "conflict"
        }

        if (current && !current.ok && current.report.status === "incompatible") {
            return "conflict"
        }

        const revision = Math.max(this.revisionValue_, current?.ok ? current.revision : 0) + 1
        const updatedAt = this.now()
        const envelope = createInventoryEnvelope(
            toJS(this.document),
            revision,
            updatedAt,
            this.writerId,
            this.schemaVersion
        )
        this.revisionValue_ = revision
        this.updatedAt = updatedAt
        this.pendingEnvelope = envelope
        if (stepId) this.pendingCheckpointStepIds.add(stepId)

        const saved = this.writeEnvelope(envelope)
        if (!saved) {
            this.dirty = true
            return "dirty"
        }

        this.baseWriterId = this.writerId
        if (!this.dirty && this.pendingCheckpointStepIds.size > 0) {
            this.pendingCheckpointStepIds.forEach(id => this.writeCheckpoint(id))
            this.pendingCheckpointStepIds.clear()
        }
        this.syncView()
        return "saved"
    }

    private writeEnvelope(envelope: InventoryPipelineEnvelope): boolean {
        try {
            this.storage.setItem(this.name, serializeInventoryEnvelope(envelope))
            this.lastLoad = {
                status: "restored",
                format: envelope.format,
                schemaVersion: envelope.schemaVersion
            }
            return true
        } catch (error) {
            this.dirty = true
            const quota = isPipelineQuotaError(error)
            this.lastLoad = {
                status: "corrupt",
                reason: `${
                    quota ? "storage quota exceeded" : "storage write failed"
                }: ${errorMessage(error)}`
            }
            return false
        }
    }

    private writeCheckpoint(stepId: string): void {
        const record = this.document.records[stepId]
        if (!record) return
        const checkpoint: InventoryCheckpoint = {
            marker: INVENTORY_CHECKPOINT_MARKER,
            schemaVersion: this.schemaVersion,
            revision: this.revisionValue_,
            updatedAt: this.updatedAt,
            pipelineId: this.pipelineId,
            stepId,
            record: toJS(record)
        }
        try {
            this.storage.setItem(this.checkpointKey(stepId), JSON.stringify(checkpoint))
        } catch {
            // The main document is authoritative; recovery loses at most this tail.
        }
    }

    private checkpointKey(stepId: string): string {
        return `${this.name}:checkpoint:${encodeURIComponent(stepId)}`
    }

    private safeGet(key: string): string | null {
        try {
            return this.storage.getItem(key)
        } catch {
            return null
        }
    }

    private acquireLease(): boolean {
        const now = this.now()
        const current = parseInventoryLease(this.safeGet(this.leaseKey()))
        if (current && current.expiresAt > now && current.ownerId !== this.writerId) {
            return false
        }

        const token = createLeaseToken()
        const lease: InventoryLease = {
            marker: INVENTORY_LEASE_MARKER,
            ownerId: this.writerId,
            token,
            expiresAt: now + this.leaseDurationMs
        }
        try {
            this.storage.setItem(this.leaseKey(), JSON.stringify(lease))
        } catch {
            return false
        }

        const persisted = parseInventoryLease(this.safeGet(this.leaseKey()))
        if (!persisted || persisted.ownerId !== this.writerId || persisted.token !== token) {
            return false
        }
        this.leaseToken = token
        return true
    }

    private verifyLease(): boolean {
        if (!this.leaseToken) return false
        const lease = parseInventoryLease(this.safeGet(this.leaseKey()))
        return (
            lease !== null &&
            lease.ownerId === this.writerId &&
            lease.token === this.leaseToken &&
            lease.expiresAt > this.now()
        )
    }

    private startLeaseHeartbeat(): void {
        const interval = Math.max(50, Math.floor(this.leaseDurationMs / 3))
        this.leaseTimer = setInterval(() => {
            const lease = parseInventoryLease(this.safeGet(this.leaseKey()))
            if (!lease || lease.ownerId !== this.writerId || lease.token !== this.leaseToken) {
                this.leaseLost = true
                return
            }
            const renewed: InventoryLease = {
                ...lease,
                expiresAt: this.now() + this.leaseDurationMs
            }
            try {
                this.storage.setItem(this.leaseKey(), JSON.stringify(renewed))
            } catch {
                this.leaseLost = true
            }
        }, interval)
        ;(this.leaseTimer as any)?.unref?.()
    }

    private releaseLease(): void {
        if (this.leaseTimer !== null) {
            clearInterval(this.leaseTimer)
            this.leaseTimer = null
        }
        if (!this.leaseToken) return
        const lease = parseInventoryLease(this.safeGet(this.leaseKey()))
        if (lease && lease.ownerId === this.writerId && lease.token === this.leaseToken) {
            try {
                this.storage.removeItem(this.leaseKey())
            } catch {
                // Release is best effort.
            }
        }
        this.leaseToken = null
    }

    private leaseKey(): string {
        return `${this.name}:lease`
    }

    private allStepsCompleted(): boolean {
        return this.steps.every(step => this.document.records[step.id]?.state === "completed")
    }

    private completedStepCount(): number {
        return this.steps.filter(step => this.document.records[step.id]?.state === "completed")
            .length
    }

    private nextStepId(): string | null {
        const next = this.steps.find(step => this.document.records[step.id]?.state !== "completed")
        return next?.id ?? null
    }

    private currentStepId(): string | null {
        const running = this.steps.find(step => this.document.records[step.id]?.state === "running")
        return running?.id ?? this.nextStepId()
    }

    private syncView(patch: Partial<InventoryPipelineViewState> = {}): void {
        runInAction(() => {
            assign(this.state, {
                revision: this.revisionValue_,
                complete: this.document.complete,
                currentStepId: this.currentStepId(),
                nextStepId: this.nextStepId(),
                completedSteps: this.completedStepCount(),
                totalSteps: this.steps.length,
                lastLoad: this.lastLoad,
                ...patch
            })
        })
    }

    private runResult(
        status: InventoryPipelineRunResult["status"],
        error?: unknown,
        resumed = this.completedStepCount() > 0
    ): InventoryPipelineRunResult {
        return {
            status,
            resumed,
            completedSteps: this.completedStepCount(),
            totalSteps: this.steps.length,
            currentStepId: this.currentStepId() ?? undefined,
            nextStepId: this.nextStepId() ?? undefined,
            error
        }
    }
}

function stepIndex(steps: readonly NormalizedInventoryStep[], stepId: string): number {
    return steps.findIndex(step => step.id === stepId)
}

export function createInventoryPipeline(
    options: InventoryPipelineOptions
): PersistentInventoryPipeline {
    return new PersistentInventoryPipeline(options)
}
