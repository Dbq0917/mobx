import type { InventoryPipelineStorage } from "./types"

export class MemoryPipelineStorage implements InventoryPipelineStorage {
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

    size(): number {
        return this.values.size
    }
}

const QUOTA_ERROR_NAMES = new Set([
    "QuotaExceededError",
    "NS_ERROR_DOM_QUOTA_REACHED",
    "WritableStreamError"
])

export function isPipelineQuotaError(error: unknown): boolean {
    if (!error) return false
    const candidate = error as { name?: string; code?: number; message?: string }
    if (candidate.name && QUOTA_ERROR_NAMES.has(candidate.name)) return true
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
        const storage = (globalThis as any).localStorage
        if (
            storage &&
            typeof storage.getItem === "function" &&
            typeof storage.setItem === "function"
        ) {
            return storage as Storage
        }
    } catch {
        return null
    }
    return null
}

export class LocalStoragePipelineStorage implements InventoryPipelineStorage {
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

export function createDefaultPipelineStorage(): InventoryPipelineStorage {
    const storage = new LocalStoragePipelineStorage()
    return storage.available ? storage : new MemoryPipelineStorage()
}
