import type { KeyValueStorage } from "./types"

export type { KeyValueStorage }

/**
 * In-memory storage for tests, SSR and hosts without a persistent store.
 * Mirrors the synchronous `localStorage` contract.
 */
export class MemoryStorage implements KeyValueStorage {
    private readonly values = new Map<string, string>()

    getItem(key: string): string | null {
        return this.values.has(key) ? this.values.get(key)! : null
    }

    setItem(key: string, value: string): void {
        this.values.set(key, value)
    }

    removeItem(key: string): void {
        this.values.delete(key)
    }

    /** Test/inspection helper. */
    size(): number {
        return this.values.size
    }
}

const QUOTA_ERROR_NAMES = new Set([
    "QuotaExceededError",
    "NS_ERROR_DOM_QUOTA_REACHED",
    "WritableStreamError"
])

/**
 * True when an error looks like storage quota exhaustion (or a denied write
 * on a locked-down device). Callers must treat these as recoverable: the
 * in-memory state stays authoritative and the next write can catch up.
 */
export function isQuotaError(error: unknown): boolean {
    if (!error) return false
    const candidate = error as { name?: string; code?: number; message?: string }
    if (candidate.name && QUOTA_ERROR_NAMES.has(candidate.name)) return true
    // Legacy WebKit / IE quota codes.
    if (candidate.code === 22 || candidate.code === 1014) return true
    const message = String(candidate.message || error).toLowerCase()
    return (
        message.includes("quota") ||
        message.includes("exceeded the storage") ||
        message.includes("storage space") ||
        message.includes("disk full")
    )
}

function getGlobalLocalStorage(): Storage | null {
    try {
        const globalAny = globalThis as any
        const storage = globalAny.localStorage
        if (
            storage &&
            typeof storage.getItem === "function" &&
            typeof storage.setItem === "function"
        ) {
            return storage as Storage
        }
    } catch {
        // Accessing localStorage can throw in sandboxed contexts; fall through.
    }
    return null
}

/**
 * Adapts the platform `localStorage` to the minimal port. Every method is
 * safe to call: a blocked or unavailable storage degrades to a no-op-ish
 * adapter that throws on write? No — reads return null and writes are
 * swallowed? We keep the throw so the engine can classify quota/denied
 * errors and run its recovery path; construction itself never throws.
 */
export class LocalStorageAdapter implements KeyValueStorage {
    private readonly storage: Storage | null

    constructor(storage?: Storage | null) {
        this.storage = storage === undefined ? getGlobalLocalStorage() : storage
    }

    get available(): boolean {
        return this.storage !== null
    }

    getItem(key: string): string | null {
        if (!this.storage) return null
        try {
            return this.storage.getItem(key)
        } catch {
            return null
        }
    }

    setItem(key: string, value: string): void {
        if (!this.storage) {
            throw new Error("localStorage is unavailable")
        }
        this.storage.setItem(key, value)
    }

    removeItem(key: string): void {
        if (!this.storage) return
        try {
            this.storage.removeItem(key)
        } catch {
            // Removal is best effort.
        }
    }
}

/**
 * Returns a usable storage adapter: `localStorage` when available, otherwise
 * an in-memory store so the board keeps working in restricted environments.
 */
export function createDefaultStorage(): KeyValueStorage {
    const adapter = new LocalStorageAdapter()
    return adapter.available ? adapter : new MemoryStorage()
}
