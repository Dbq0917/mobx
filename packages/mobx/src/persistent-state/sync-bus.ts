import type { SyncBus, SyncMessage } from "./types"
import { arrayFrom } from "../utils/utils"

let busSequence = 0

function createBusId(prefix: string): string {
    busSequence += 1
    return `${prefix}-${Date.now().toString(36)}-${busSequence}-${Math.random()
        .toString(36)
        .slice(2, 8)}`
}

/**
 * In-process pub/sub bus. Every subscriber receives every message; stores
 * ignore their own messages via `originId`. Used by tests and by hosts that
 * run multiple store instances in one runtime.
 */
export class MemorySyncBus implements SyncBus {
    readonly id = createBusId("memory-bus")
    private readonly listeners = new Set<(message: SyncMessage) => void>()

    publish(message: SyncMessage): void {
        for (const listener of arrayFrom(this.listeners)) {
            listener(message)
        }
    }

    subscribe(listener: (message: SyncMessage) => void): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    get listenerCount(): number {
        return this.listeners.size
    }
}

interface StorageEventLike {
    key: string | null
    newValue: string | null
}

/**
 * Cross-window bus for browser-like environments.
 *
 * Two delivery channels are combined, whichever the runtime provides:
 * - `BroadcastChannel` for same-origin contexts;
 * - the `storage` event fired in *other* windows when the backing key changes.
 *
 * Duplicate delivery is harmless because the store applies envelopes only in
 * strict revision order.
 */
export class WebSyncBus implements SyncBus {
    readonly id = createBusId("web-bus")
    private readonly channel: BroadcastChannel | null
    private readonly windowRef: Window | null
    private readonly listeners = new Set<(message: SyncMessage) => void>()
    private readonly storageHandler: ((event: Event) => void) | null

    constructor(private readonly storageKey: string) {
        const globalAny = globalThis as any
        this.windowRef =
            typeof window !== "undefined" ? (window as Window) : globalAny.window ?? null

        if (typeof globalAny.BroadcastChannel === "function") {
            try {
                const channel: BroadcastChannel = new globalAny.BroadcastChannel(
                    `mobx-persistent-shared-state:${storageKey}`
                )
                channel.onmessage = (event: MessageEvent) => {
                    this.dispatch(event.data as SyncMessage)
                }
                this.channel = channel
            } catch {
                this.channel = null
            }
        } else {
            this.channel = null
        }

        if (this.windowRef && typeof this.windowRef.addEventListener === "function") {
            this.storageHandler = (event: Event) => {
                const storageEvent = event as unknown as StorageEventLike
                if (storageEvent.key !== this.storageKey || storageEvent.newValue == null) return
                try {
                    const parsed = JSON.parse(storageEvent.newValue) as SyncMessage["envelope"]
                    if (parsed && typeof parsed.rev === "number") {
                        this.dispatch({ originId: parsed.origin ?? "unknown", envelope: parsed })
                    }
                } catch {
                    // Ignore unrelated / malformed storage events.
                }
            }
            this.windowRef.addEventListener("storage", this.storageHandler)
        } else {
            this.storageHandler = null
        }
    }

    private dispatch(message: SyncMessage): void {
        if (!message || !message.envelope) return
        for (const listener of arrayFrom(this.listeners)) {
            listener(message)
        }
    }

    publish(message: SyncMessage): void {
        if (this.channel) {
            try {
                this.channel.postMessage(message)
            } catch {
                // Transport failure must not block the local commit.
            }
        }
    }

    subscribe(listener: (message: SyncMessage) => void): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    /** Release the underlying channel and window listener. */
    dispose(): void {
        this.listeners.clear()
        if (this.channel) {
            try {
                this.channel.close()
            } catch {
                // ignore
            }
        }
        if (this.windowRef && this.storageHandler) {
            this.windowRef.removeEventListener("storage", this.storageHandler)
        }
    }
}

/** Default bus for a storage key: web channels when available, else a memory bus. */
export function createDefaultSyncBus(storageKey: string): SyncBus {
    const globalAny = globalThis as any
    const hasWebEvents =
        (typeof window !== "undefined" && typeof window.addEventListener === "function") ||
        typeof globalAny.BroadcastChannel === "function"
    return hasWebEvents ? new WebSyncBus(storageKey) : new MemorySyncBus()
}
