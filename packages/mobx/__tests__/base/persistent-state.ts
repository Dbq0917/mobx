import {
    autorun,
    createKanbanBoard,
    createDefaultFilters,
    createDefaultView,
    getKanbanBoard,
    KANBAN_FILTER_GROUPS,
    LocalStorageAdapter,
    MemoryStorage,
    MemorySyncBus,
    resetKanbanBoardRegistry,
    selectFilteredTickets,
    selectKanbanGroups,
    WebSyncBus,
    ENVELOPE_MARKER
} from "../../src/mobx"
import type {
    KanbanBoardState,
    KanbanFilterValue,
    KeyValueStorage,
    LoadReport
} from "../../src/mobx"

function sampleFilterValue(groupIndex: number, kind: string): KanbanFilterValue {
    if (kind === "multi") return [`option-${groupIndex}-a`, `option-${groupIndex}-b`]
    if (kind === "boolean") return true
    if (kind === "range") return { from: groupIndex * 100, to: groupIndex * 100 + 99 }
    return `condition-${groupIndex}`
}

function tunedFilters(): Record<string, KanbanFilterValue> {
    const filters = createDefaultFilters()
    KANBAN_FILTER_GROUPS.forEach((group, index) => {
        filters[group.id] = sampleFilterValue(index, group.kind)
    })
    return filters
}

function plainBoardState(keyword = ""): KanbanBoardState {
    const view = createDefaultView()
    if (keyword) view.filters.keyword = keyword
    return {
        view,
        tickets: [
            {
                id: "T-1001",
                title: "登录验证码一直收不到",
                status: "pending",
                priority: "high",
                assignee: "林晓",
                channel: "email",
                updatedAt: 1000
            }
        ]
    }
}

/** Storage whose setItem calls fail with quota errors until flipped. */
class QuotaStorage implements KeyValueStorage {
    private readonly inner = new MemoryStorage()
    failing = true

    getItem(key: string): string | null {
        return this.inner.getItem(key)
    }

    setItem(key: string, value: string): void {
        if (this.failing) {
            const error = new Error(
                "Failed to execute 'setItem' on 'Storage': quota exceeded"
            ) as Error & {
                name: string
            }
            error.name = "QuotaExceededError"
            throw error
        }
        this.inner.setItem(key, value)
    }

    removeItem(key: string): void {
        this.inner.removeItem(key)
    }

    rawGet(key: string): string | null {
        return this.inner.getItem(key)
    }
}

/** Fails the main key write while a stale legacy key still occupies quota. */
class LegacyQuotaStorage implements KeyValueStorage {
    private readonly inner = new MemoryStorage()

    constructor(private readonly legacyKey: string) {}

    getItem(key: string): string | null {
        return this.inner.getItem(key)
    }

    setItem(key: string, value: string): void {
        if (key !== this.legacyKey && this.inner.getItem(this.legacyKey) !== null) {
            const error = new Error("QuotaExceededError: storage quota exhausted") as Error & {
                name: string
            }
            error.name = "QuotaExceededError"
            throw error
        }
        this.inner.setItem(key, value)
    }

    removeItem(key: string): void {
        this.inner.removeItem(key)
    }

    seedLegacy(key: string, value: string): void {
        this.inner.setItem(key, value)
    }
}

describe("persistent shared kanban state", () => {
    beforeEach(() => {
        localStorage.clear()
        resetKanbanBoardRegistry()
    })

    afterEach(() => {
        resetKanbanBoardRegistry()
        localStorage.clear()
    })

    test("ships exactly twenty-three filter condition groups", () => {
        expect(KANBAN_FILTER_GROUPS).toHaveLength(23)
        expect(new Set(KANBAN_FILTER_GROUPS.map(group => group.id)).size).toBe(23)
    })

    test("cold start restores every tuned condition, grouping and expansion after reload", () => {
        const storage = new MemoryStorage()
        const first = createKanbanBoard({
            name: "board-reload",
            storage,
            bus: null,
            originId: "window-before-reload",
            now: () => 1000
        })

        const tuned = tunedFilters()
        first.setFilters(tuned)
        first.setGroupBy("assignee")
        first.setExpanded("filterConditions", false)
        first.setExpanded("groupPending", false)
        first.archiveTicket("T-1001")
        const savedRevision = first.engine.rev
        first.dispose()

        // A reload is a brand new process/instance reading the same storage.
        const reloaded = createKanbanBoard({
            name: "board-reload",
            storage,
            bus: null,
            originId: "window-after-reload",
            now: () => 2000
        })

        expect(reloaded.state.view.groupBy).toBe("assignee")
        expect(reloaded.state.view.expanded.filterConditions).toBe(false)
        expect(reloaded.state.view.expanded.groupPending).toBe(false)
        for (const group of KANBAN_FILTER_GROUPS) {
            expect(reloaded.state.view.filters[group.id]).toEqual(tuned[group.id])
        }
        expect(reloaded.getTicket("T-1001")?.status).toBe("archived")
        expect(reloaded.engine.rev).toBe(savedRevision)

        // The revision chain continues after restore instead of restarting.
        reloaded.setGroupBy("channel")
        expect(reloaded.engine.rev).toBe(savedRevision + 1)
        const envelope = JSON.parse(storage.getItem("board-reload") as string)
        expect(envelope.marker).toBe(ENVELOPE_MARKER)
        expect(envelope.format).toBe(2)
        expect(envelope.schemaVersion).toBe(1)
        expect(envelope.rev).toBe(savedRevision + 1)
        expect(envelope.payload.view.groupBy).toBe("channel")
        reloaded.dispose()
    })

    test("prewarm applies a warmer document and never rolls newer local state back", () => {
        const storage = new MemoryStorage()
        const board = createKanbanBoard({
            name: "prewarm-board",
            storage,
            bus: null,
            now: () => 100
        })
        board.setFilter("keyword", "本地最新")
        expect(board.engine.rev).toBe(1)

        // Warm-up finds a newer document left by another session.
        const warmerPayload: KanbanBoardState = {
            view: createDefaultView(),
            tickets: []
        }
        warmerPayload.view.filters.keyword = "预热加载"
        storage.setItem(
            "prewarm-board",
            JSON.stringify({
                marker: ENVELOPE_MARKER,
                format: 2,
                schemaVersion: 1,
                rev: 5,
                ts: 5000,
                origin: "other-session",
                payload: warmerPayload
            })
        )

        const report = board.prewarm()
        expect(report.status).toBe("restored")
        expect(board.engine.rev).toBe(5)
        expect(board.state.view.filters.keyword).toBe("预热加载")

        // An older stored copy arriving during warm-up must not reset the board.
        storage.setItem(
            "prewarm-board",
            JSON.stringify({
                marker: ENVELOPE_MARKER,
                format: 2,
                schemaVersion: 1,
                rev: 2,
                ts: 1,
                origin: "old-session",
                payload: plainBoardState("旧值")
            })
        )
        const secondReport = board.prewarm()
        expect(secondReport.status).toBe("restored")
        expect(board.engine.rev).toBe(5)
        expect(board.state.view.filters.keyword).toBe("预热加载")
        board.dispose()
    })

    test("the shared board survives detail navigation as one singleton and stays reactive", () => {
        const board = getKanbanBoard({ name: "support-ticket-kanban" })
        board.setGroupBy("priority")
        board.setFilter("keyword", "发票")
        board.setExpanded("filterConditions", false)

        const observations: string[] = []
        const viewDisposer = autorun(() => {
            observations.push(
                `${board.state.view.groupBy}:${String(board.state.view.filters.keyword)}`
            )
        })
        expect(observations[observations.length - 1]).toBe("priority:发票")

        // Leaving the board for the detail view disposes the view reaction.
        viewDisposer()

        // Coming back resolves the same shared root store; nothing resets.
        const returned = getKanbanBoard({ name: "support-ticket-kanban" })
        expect(returned).toBe(board)
        expect(returned.state.view.groupBy).toBe("priority")
        expect(returned.state.view.filters.keyword).toBe("发票")
        expect(returned.state.view.expanded.filterConditions).toBe(false)

        const remountDisposer = autorun(() => {
            observations.push(
                `${board.state.view.groupBy}:${String(board.state.view.filters.keyword)}`
            )
        })
        board.setFilter("keyword", "验证码")
        expect(observations[observations.length - 1]).toBe("priority:验证码")
        remountDisposer()
    })

    test("two windows see the same board; an archive in one reaches the other", () => {
        const storage = new MemoryStorage()
        const bus = new MemorySyncBus()
        const windowA = createKanbanBoard({
            name: "kanban-two-windows",
            storage,
            bus,
            originId: "window-A",
            now: () => 1000
        })
        const windowB = createKanbanBoard({
            name: "kanban-two-windows",
            storage,
            bus,
            originId: "window-B",
            now: () => 1000
        })

        expect(windowA.getTicket("T-1001")?.status).toBe("pending")
        expect(windowB.getTicket("T-1001")?.status).toBe("pending")

        expect(windowA.archiveTicket("T-1001")).toBe(true)
        expect(windowA.getTicket("T-1001")?.status).toBe("archived")
        // The stale pending value in the other window is replaced.
        expect(windowB.getTicket("T-1001")?.status).toBe("archived")
        expect(windowB.engine.rev).toBe(windowA.engine.rev)

        windowA.setGroupBy("assignee")
        expect(windowB.state.view.groupBy).toBe("assignee")
        expect(windowB.engine.rev).toBe(windowA.engine.rev)

        windowA.dispose()
        windowB.dispose()
    })

    test("a late stale envelope cannot push the old pending value back over the new archive", () => {
        const storage = new MemoryStorage()
        const bus = new MemorySyncBus()
        const windowA = createKanbanBoard({
            name: "kanban-stale",
            storage,
            bus,
            originId: "window-A",
            now: () => 1000
        })
        windowA.archiveTicket("T-1001")
        windowA.setGroupBy("assignee")
        const currentRevision = windowA.engine.rev

        const onStaleMessage = jest.fn()
        const windowC = createKanbanBoard({
            name: "kanban-stale",
            storage,
            bus,
            originId: "window-C",
            onStaleMessage
        })
        // A freshly opened window hydrates the newest durable document.
        expect(windowC.engine.rev).toBe(currentRevision)
        expect(windowC.getTicket("T-1001")?.status).toBe("archived")

        // An old window's delayed message carries revision 1 with T-1001 pending.
        bus.publish({
            originId: "late-old-window",
            envelope: {
                marker: ENVELOPE_MARKER,
                format: 2,
                schemaVersion: 1,
                rev: 1,
                ts: 999,
                origin: "late-old-window",
                payload: plainBoardState()
            }
        })

        expect(onStaleMessage).toHaveBeenCalledWith({ remoteRev: 1, localRev: currentRevision })
        expect(windowC.getTicket("T-1001")?.status).toBe("archived")
        expect(windowC.state.view.groupBy).toBe("assignee")
        expect(windowA.getTicket("T-1001")?.status).toBe("archived")

        windowA.dispose()
        windowC.dispose()
    })

    test("concurrent equal-revision commits resolve by timestamp", () => {
        const storage = new MemoryStorage()
        const bus = new MemorySyncBus()
        const boardA = createKanbanBoard({
            name: "kanban-tie",
            storage,
            bus,
            originId: "a",
            now: () => 1000
        })
        const boardB = createKanbanBoard({
            name: "kanban-tie",
            storage,
            bus,
            originId: "b",
            now: () => 1000
        })

        boardA.setFilter("keyword", "first")
        expect(boardB.state.view.filters.keyword).toBe("first")

        bus.publish({
            originId: "concurrent-writer",
            envelope: {
                marker: ENVELOPE_MARKER,
                format: 2,
                schemaVersion: 1,
                rev: boardA.engine.rev,
                ts: 2000,
                origin: "concurrent-writer",
                payload: plainBoardState("second")
            }
        })

        expect(boardA.state.view.filters.keyword).toBe("second")
        expect(boardB.state.view.filters.keyword).toBe("second")

        boardA.dispose()
        boardB.dispose()
    })

    test("recognizes the previous wire envelope and continues its revision chain", () => {
        const storage = new MemoryStorage()
        const onLoadReport = jest.fn()
        storage.setItem(
            "legacy-wire",
            JSON.stringify({
                kind: "mobx-shared-state",
                version: 1,
                revision: 4,
                updatedAt: 5000,
                originId: "old-app-build",
                data: {
                    view: {
                        filters: { keyword: "旧格式条件" },
                        groupBy: "priority",
                        expanded: { filterConditions: false }
                    },
                    tickets: [
                        {
                            id: "T-OLD",
                            title: "升级前留下的工单",
                            status: "todo",
                            priority: "high",
                            assignee: "阿旧",
                            channel: "sms",
                            updatedAt: 1
                        }
                    ]
                }
            })
        )

        const board = createKanbanBoard({
            name: "legacy-wire",
            storage,
            bus: null,
            onLoadReport
        })

        expect(onLoadReport).toHaveBeenCalledWith(expect.objectContaining({ status: "migrated" }))
        expect(board.engine.rev).toBe(4)
        expect(board.state.view.filters.keyword).toBe("旧格式条件")
        expect(board.state.view.groupBy).toBe("priority")
        expect(board.state.view.expanded.filterConditions).toBe(false)
        // Legacy column vocabulary is understood.
        expect(board.getTicket("T-OLD")?.status).toBe("pending")

        board.setGroupBy("none")
        expect(board.engine.rev).toBe(5)
        const rewritten = JSON.parse(storage.getItem("legacy-wire") as string)
        expect(rewritten.marker).toBe(ENVELOPE_MARKER)
        expect(rewritten.format).toBe(2)
        expect(rewritten.rev).toBe(5)
        board.dispose()
    })

    test("migrates the flat v0 shape with renamed group/collapsed fields and fills all 23 conditions", () => {
        const storage = new MemoryStorage()
        storage.setItem(
            "flat-v0",
            JSON.stringify({
                group: "owner",
                collapsed: { filterConditions: true, groupPending: true },
                filters: {
                    keyword: "跨版本迁移",
                    channel: ["chat", "email"],
                    priority: ["urgent"],
                    unreadOnly: true
                },
                tickets: [
                    {
                        id: "T-V0",
                        title: "老套路存的工单",
                        status: "closed",
                        priority: "normal",
                        assignee: "迁移组",
                        channel: "chat",
                        updatedAt: 42
                    }
                ]
            })
        )

        const reports: LoadReport[] = []
        const board = createKanbanBoard({
            name: "flat-v0",
            storage,
            bus: null,
            onLoadReport: report => reports.push(report)
        })

        expect(reports[0].status).toBe("migrated")
        expect(board.state.view.groupBy).toBe("assignee")
        expect(board.state.view.expanded.filterConditions).toBe(false)
        expect(board.state.view.expanded.groupPending).toBe(false)
        expect(board.state.view.filters.keyword).toBe("跨版本迁移")
        expect(board.state.view.filters.channel).toEqual(["chat", "email"])
        expect(board.state.view.filters.priority).toEqual(["urgent"])
        expect(board.state.view.filters.unreadOnly).toBe(true)
        for (const group of KANBAN_FILTER_GROUPS) {
            expect(group.id in board.state.view.filters).toBe(true)
        }
        expect(board.getTicket("T-V0")?.status).toBe("archived")
        board.dispose()
    })

    test("corrupt stored JSON is quarantined and replaced with a usable document", () => {
        const storage = new MemoryStorage()
        storage.setItem("corrupt-key", "{this is not json")
        const reports: LoadReport[] = []
        const board = createKanbanBoard({
            name: "corrupt-key",
            storage,
            bus: null,
            onLoadReport: report => reports.push(report)
        })

        expect(reports[0].status).toBe("corrupt")
        expect(board.state.view.groupBy).toBe("status")

        const repaired = JSON.parse(storage.getItem("corrupt-key") as string)
        expect(repaired.marker).toBe(ENVELOPE_MARKER)
        expect(repaired.payload.view.filters).toBeDefined()

        board.setFilter("keyword", "恢复看板")
        expect(board.state.view.filters.keyword).toBe("恢复看板")
        expect(board.engine.status.lastError).toBeNull()
        board.dispose()
    })

    test("a newer unsupported envelope is not applied and its bytes are preserved", () => {
        const storage = new MemoryStorage()
        const future = {
            marker: ENVELOPE_MARKER,
            format: 99,
            schemaVersion: 5,
            rev: 9,
            ts: 1,
            origin: "future-build",
            payload: { unexpected: true }
        }
        storage.setItem("future-key", JSON.stringify(future))
        const reports: LoadReport[] = []
        const board = createKanbanBoard({
            name: "future-key",
            storage,
            bus: null,
            onLoadReport: report => reports.push(report)
        })

        expect(reports[0].status).toBe("incompatible")
        expect(board.engine.rev).toBe(0)
        expect(board.state.view.groupBy).toBe("status")
        expect(storage.getItem("future-key")).toContain('"format":99')
        board.dispose()
    })

    test("quota exhaustion never blocks the board and a later flush/commit catches up", () => {
        const storage = new QuotaStorage()
        const board = createKanbanBoard({ name: "quota-board", storage, bus: null, now: () => 100 })

        expect(() => board.setFilter("keyword", "第一次调整")).not.toThrow()
        // The screen keeps working from the in-memory document.
        expect(board.state.view.filters.keyword).toBe("第一次调整")
        expect(board.engine.status.dirty).toBe(true)
        expect(board.engine.status.quotaExceeded).toBe(true)
        expect(board.engine.status.lastError).toContain("quota")
        expect(board.flush()).toBe(false)

        // Quota recovers (user freed space / next attempt allowed).
        storage.failing = false
        expect(board.flush()).toBe(true)
        expect(board.engine.status.dirty).toBe(false)
        expect(board.engine.status.saved).toBe(true)

        // A later change is durably stored and a reload resumes the latest.
        board.setFilter("keyword", "第二次调整")
        const reloaded = createKanbanBoard({ name: "quota-board", storage, bus: null })
        expect(reloaded.state.view.filters.keyword).toBe("第二次调整")
        board.dispose()
        reloaded.dispose()
    })

    test("a quota write evicts stale legacy cache keys and retries successfully", () => {
        const legacyKey = "kanban:legacy-v0"
        const storage = new LegacyQuotaStorage(legacyKey)
        storage.seedLegacy(legacyKey, JSON.stringify({ old: "unused copy" }))

        const board = createKanbanBoard({
            name: "kanban-current",
            storage,
            bus: null,
            legacyKeys: [legacyKey]
        })

        board.setGroupBy("channel")

        expect(storage.getItem(legacyKey)).toBeNull()
        const envelope = JSON.parse(storage.getItem("kanban-current") as string)
        expect(envelope.payload.view.groupBy).toBe("channel")
        expect(board.engine.status.saved).toBe(true)
        expect(board.engine.status.quotaExceeded).toBe(false)
        board.dispose()
    })

    test("the window storage-event bridge applies envelopes written by another window", () => {
        const key = "kanban-web-event"
        localStorage.clear()
        const bus = new WebSyncBus(key)
        const board = createKanbanBoard({
            name: key,
            storage: new LocalStorageAdapter(),
            bus,
            originId: "this-window"
        })

        const otherState = plainBoardState()
        otherState.tickets[0].status = "archived"
        const envelope = {
            marker: ENVELOPE_MARKER,
            format: 2,
            schemaVersion: 1,
            rev: 7,
            ts: 1234,
            origin: "other-window",
            payload: otherState
        }
        localStorage.setItem(key, JSON.stringify(envelope))
        window.dispatchEvent(
            new StorageEvent("storage", {
                key,
                oldValue: null,
                newValue: localStorage.getItem(key)
            })
        )

        expect(board.engine.rev).toBe(7)
        expect(board.getTicket("T-1001")?.status).toBe("archived")

        // Events for unrelated keys are ignored.
        window.dispatchEvent(
            new StorageEvent("storage", { key: "unrelated-key", oldValue: null, newValue: "{}" })
        )
        expect(board.engine.rev).toBe(7)

        board.dispose()
        bus.dispose()
    })

    test("grouping selectors and filter matching reflect the shared state", () => {
        const board = createKanbanBoard({
            name: "selector-board",
            storage: new MemoryStorage(),
            bus: null
        })

        expect(KANBAN_FILTER_GROUPS.length).toBe(23)
        let groups = selectKanbanGroups(board.state)
        expect(groups.map(group => group.key)).toEqual(["pending", "archived"])
        expect(groups.find(group => group.key === "pending")?.tickets).toHaveLength(4)

        board.setGroupBy("priority")
        groups = selectKanbanGroups(board.state)
        expect(groups[0].key).toBe("urgent")
        expect(
            groups.find(group => group.key === "high")?.tickets.map(ticket => ticket.id)
        ).toEqual(["T-1001", "T-1004"])

        expect(selectFilteredTickets(board.state)).toHaveLength(5)
        board.setFilter("keyword", "发票")
        expect(selectFilteredTickets(board.state).map(ticket => ticket.id)).toEqual(["T-1002"])
        board.dispose()
    })
})
