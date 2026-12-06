import { createPersistentSharedState } from "./persistent-shared-state"
import type { KeyValueStorage } from "./storage"
import type { LoadReport, SyncBus } from "./types"
import { isArray } from "../utils/utils"

export const KANBAN_BOARD_NAME = "support-ticket-kanban"
export const KANBAN_SCHEMA_VERSION = 1

export type KanbanColumn = "pending" | "archived"
export type KanbanGroupBy = "status" | "priority" | "assignee" | "channel" | "none"
export type KanbanPriority = "low" | "normal" | "high" | "urgent"

export interface KanbanRange {
    from: number | null
    to: number | null
}

export type KanbanFilterValue = string | string[] | boolean | KanbanRange
export type KanbanFilterKind = "text" | "multi" | "boolean" | "range"

export interface KanbanFilterGroup {
    id: string
    label: string
    kind: KanbanFilterKind
}

/**
 * The twenty-three filter condition groups the support shift tunes. Each group
 * is an independent piece of view state that must survive detail navigation,
 * reloads and cross-window sync.
 */
export const KANBAN_FILTER_GROUPS: readonly KanbanFilterGroup[] = [
    { id: "keyword", label: "关键词", kind: "text" },
    { id: "ticketId", label: "工单编号", kind: "text" },
    { id: "channel", label: "来源渠道", kind: "multi" },
    { id: "priority", label: "优先级", kind: "multi" },
    { id: "statusFilter", label: "工单状态", kind: "multi" },
    { id: "assignee", label: "处理人", kind: "multi" },
    { id: "team", label: "处理组", kind: "multi" },
    { id: "tags", label: "标签", kind: "multi" },
    { id: "customerSegment", label: "客户分层", kind: "multi" },
    { id: "language", label: "语言", kind: "multi" },
    { id: "region", label: "地区", kind: "multi" },
    { id: "dateRange", label: "创建时间", kind: "range" },
    { id: "updatedRange", label: "更新时间", kind: "range" },
    { id: "slaState", label: "SLA 状态", kind: "multi" },
    { id: "satisfaction", label: "满意度", kind: "multi" },
    { id: "attachment", label: "带附件", kind: "boolean" },
    { id: "unreadOnly", label: "仅未读", kind: "boolean" },
    { id: "flaggedOnly", label: "仅星标", kind: "boolean" },
    { id: "archivedIncluded", label: "包含已归档", kind: "boolean" },
    { id: "mergeDuplicates", label: "合并重复单", kind: "boolean" },
    { id: "aiSuggested", label: "AI 建议", kind: "boolean" },
    { id: "followUpRequired", label: "待跟进", kind: "boolean" },
    { id: "lastShift", label: "上一班次", kind: "text" }
]

export type KanbanFilters = Record<string, KanbanFilterValue>

export interface KanbanTicket {
    id: string
    title: string
    status: KanbanColumn
    priority: KanbanPriority
    assignee: string
    channel: string
    updatedAt: number
    tags?: string[]
    unread?: boolean
    flagged?: boolean
}

export interface KanbanViewState {
    filters: KanbanFilters
    groupBy: KanbanGroupBy
    /** Collapsible sections/groups keyed by id; true means expanded. */
    expanded: Record<string, boolean>
}

export interface KanbanBoardState {
    view: KanbanViewState
    tickets: KanbanTicket[]
}

export function createDefaultFilters(): KanbanFilters {
    const filters: KanbanFilters = {}
    for (const group of KANBAN_FILTER_GROUPS) {
        if (group.kind === "multi") filters[group.id] = []
        else if (group.kind === "boolean") filters[group.id] = false
        else if (group.kind === "range") filters[group.id] = { from: null, to: null }
        else filters[group.id] = ""
    }
    return filters
}

export function createDefaultExpanded(): Record<string, boolean> {
    return {
        filterConditions: true,
        groupPending: true,
        groupArchived: true,
        detailPanel: false
    }
}

export function createDefaultView(): KanbanViewState {
    return {
        filters: createDefaultFilters(),
        groupBy: "status",
        expanded: createDefaultExpanded()
    }
}

export const DEFAULT_KANBAN_TICKETS: KanbanTicket[] = [
    {
        id: "T-1001",
        title: "登录验证码一直收不到",
        status: "pending",
        priority: "high",
        assignee: "林晓",
        channel: "email",
        updatedAt: 1796000000000,
        tags: ["account"],
        unread: true
    },
    {
        id: "T-1002",
        title: "发票抬头需要修改",
        status: "pending",
        priority: "normal",
        assignee: "周舟",
        channel: "chat",
        updatedAt: 1796000100000,
        tags: ["billing"]
    },
    {
        id: "T-1003",
        title: "批量导出报表失败",
        status: "pending",
        priority: "urgent",
        assignee: "陈默",
        channel: "web",
        updatedAt: 1796000200000,
        tags: ["export", "bug"],
        flagged: true
    },
    {
        id: "T-1004",
        title: "套餐升级后额度未到账",
        status: "pending",
        priority: "high",
        assignee: "林晓",
        channel: "phone",
        updatedAt: 1796000300000
    },
    {
        id: "T-1005",
        title: "旧版 App 消息推送重复",
        status: "archived",
        priority: "low",
        assignee: "周舟",
        channel: "chat",
        updatedAt: 1795900000000,
        tags: ["push"]
    }
]

const LEGACY_GROUP_BY_MAP: Record<string, KanbanGroupBy> = {
    column: "status",
    columns: "status",
    status: "status",
    priority: "priority",
    assignee: "assignee",
    owner: "assignee",
    channel: "channel",
    source: "channel",
    none: "none"
}

const LEGACY_COLUMN_MAP: Record<string, KanbanColumn> = {
    pending: "pending",
    todo: "pending",
    open: "pending",
    waiting: "pending",
    archived: "archived",
    archive: "archived",
    done: "archived",
    closed: "archived",
    resolved: "archived"
}

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !isArray(value)
}

function normalizeFilterValue(group: KanbanFilterGroup, value: unknown): KanbanFilterValue {
    if (group.kind === "multi") {
        if (isArray(value)) return value.map(item => String(item))
        if (typeof value === "string" && value.length > 0) return [value]
        return []
    }
    if (group.kind === "boolean") return Boolean(value)
    if (group.kind === "range") {
        const range = isRecord(value) ? value : {}
        const num = (input: unknown): number | null =>
            typeof input === "number" && Number.isFinite(input) ? input : null
        return { from: num(range.from), to: num(range.to) }
    }
    return value == null ? "" : String(value)
}

/**
 * Normalizes a filters record against the twenty-three known groups, filling
 * defaults for conditions introduced later and keeping unknown extra keys.
 */
export function normalizeKanbanFilters(input: unknown): KanbanFilters {
    const source = isRecord(input) ? input : {}
    const filters = createDefaultFilters()
    for (const group of KANBAN_FILTER_GROUPS) {
        if (group.id in source) {
            filters[group.id] = normalizeFilterValue(group, source[group.id])
        }
    }
    for (const [key, value] of Object.entries(source)) {
        if (
            !(key in filters) &&
            (typeof value === "string" || isArray(value) || typeof value === "boolean")
        ) {
            filters[key] = value as KanbanFilterValue
        }
    }
    return filters
}

function normalizeExpanded(input: unknown, collapsedInput?: unknown): Record<string, boolean> {
    const expanded = createDefaultExpanded()
    if (isRecord(input)) {
        for (const [key, value] of Object.entries(input)) {
            if (typeof value === "boolean") expanded[key] = value
        }
    }
    // Older builds stored a `collapsed` map with true meaning collapsed.
    if (isRecord(collapsedInput)) {
        for (const [key, value] of Object.entries(collapsedInput)) {
            if (typeof value === "boolean") expanded[key] = !value
        }
    }
    return expanded
}

function normalizeTicket(raw: unknown): KanbanTicket | null {
    if (!isRecord(raw) || typeof raw.id !== "string") return null
    const statusInput = typeof raw.status === "string" ? raw.status : "pending"
    const priorityInput = typeof raw.priority === "string" ? raw.priority : "normal"
    return {
        id: raw.id,
        title: typeof raw.title === "string" ? raw.title : raw.id,
        status: LEGACY_COLUMN_MAP[statusInput] ?? "pending",
        priority: ["low", "normal", "high", "urgent"].includes(priorityInput)
            ? (priorityInput as KanbanPriority)
            : "normal",
        assignee: typeof raw.assignee === "string" ? raw.assignee : "",
        channel: typeof raw.channel === "string" ? raw.channel : "web",
        updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
        tags: isArray(raw.tags) ? raw.tags.map(tag => String(tag)) : undefined,
        unread: typeof raw.unread === "boolean" ? raw.unread : undefined,
        flagged: typeof raw.flagged === "boolean" ? raw.flagged : undefined
    }
}

/**
 * Migrates every known historical kanban shape to the current document.
 * Handles the nested `view` envelope, the flat v0 shape with `group` /
 * `collapsed` field names, and bare arrays of tickets.
 */
export function migrateKanbanState(raw: unknown, fromSchemaVersion: number): KanbanBoardState {
    const fallback = createDefaultView()

    if (isArray(raw)) {
        return {
            view: fallback,
            tickets: raw.map(normalizeTicket).filter((t): t is KanbanTicket => t !== null)
        }
    }
    if (!isRecord(raw)) {
        return { view: fallback, tickets: [] }
    }

    const viewSource = isRecord(raw.view) ? raw.view : raw
    const filters = normalizeKanbanFilters(
        isRecord(viewSource.filters) ? viewSource.filters : raw.filters
    )
    const groupByInput =
        typeof viewSource.groupBy === "string"
            ? viewSource.groupBy
            : typeof viewSource.group === "string"
            ? viewSource.group
            : typeof raw.groupBy === "string"
            ? raw.groupBy
            : typeof raw.group === "string"
            ? raw.group
            : "status"
    const groupBy = LEGACY_GROUP_BY_MAP[groupByInput] ?? "status"
    const expanded = normalizeExpanded(
        isRecord(viewSource.expanded) ? viewSource.expanded : raw.expanded,
        isRecord(viewSource.collapsed) ? viewSource.collapsed : raw.collapsed
    )

    const ticketsSource = isArray(raw.tickets)
        ? raw.tickets
        : isArray(viewSource.tickets)
        ? viewSource.tickets
        : []
    const tickets = ticketsSource.map(normalizeTicket).filter((t): t is KanbanTicket => t !== null)

    // Version 1 documents only miss newly added filter defaults; normalization
    // above already fills every known group.
    void fromSchemaVersion
    return { view: { filters, groupBy, expanded }, tickets }
}

export interface KanbanBoardOptions {
    name?: string
    tickets?: KanbanTicket[]
    storage?: KeyValueStorage
    bus?: SyncBus | null
    now?: () => number
    originId?: string
    legacyKeys?: string[]
    onStaleMessage?: (info: { remoteRev: number; localRev: number }) => void
    onLoadReport?: (report: LoadReport) => void
}

export interface KanbanBoard {
    readonly name: string
    readonly engine: ReturnType<typeof createPersistentSharedState<KanbanBoardState>>
    readonly state: KanbanBoardState
    setFilter(id: string, value: KanbanFilterValue): void
    setFilters(values: Partial<KanbanFilters>): void
    setGroupBy(groupBy: KanbanGroupBy): void
    setExpanded(key: string, expanded: boolean): void
    toggleExpanded(key: string): void
    moveTicket(id: string, status: KanbanColumn): boolean
    archiveTicket(id: string): boolean
    restoreTicket(id: string): boolean
    getTicket(id: string): KanbanTicket | undefined
    flush(): boolean
    prewarm(): LoadReport
    dispose(): void
}

/**
 * Creates a kanban board backed by the persistent shared-state engine. The
 * board is the single shared document for the whole screen: the detail view
 * and the board view read the same MobX state, so navigating between them
 * never resets filters, grouping or expansion.
 */
export function createKanbanBoard(options: KanbanBoardOptions = {}): KanbanBoard {
    const name = options.name ?? KANBAN_BOARD_NAME
    const clock = options.now ?? (() => Date.now())
    const initialState: KanbanBoardState = {
        view: createDefaultView(),
        tickets: (options.tickets ?? DEFAULT_KANBAN_TICKETS).map(ticket => ({
            ...ticket,
            tags: ticket.tags ? [...ticket.tags] : undefined
        }))
    }

    const engine = createPersistentSharedState<KanbanBoardState>({
        name,
        initialState,
        schemaVersion: KANBAN_SCHEMA_VERSION,
        migrate: migrateKanbanState,
        storage: options.storage,
        bus: options.bus,
        now: clock,
        originId: options.originId,
        legacyKeys: options.legacyKeys ?? [
            `${name}:v0`,
            `${name}-view`,
            "support-kanban-view",
            "support-kanban:v0"
        ],
        onStaleMessage: options.onStaleMessage,
        onLoadReport: options.onLoadReport
    })

    const board: KanbanBoard = {
        name,
        engine,
        get state(): KanbanBoardState {
            return engine.state
        },
        setFilter(id, value) {
            engine.update(state => {
                state.view.filters[id] = value
            })
        },
        setFilters(values) {
            engine.update(state => {
                for (const [id, value] of Object.entries(values)) {
                    state.view.filters[id] = value as KanbanFilterValue
                }
            })
        },
        setGroupBy(groupBy) {
            engine.update(state => {
                state.view.groupBy = groupBy
            })
        },
        setExpanded(key, expanded) {
            engine.update(state => {
                state.view.expanded[key] = expanded
            })
        },
        toggleExpanded(key) {
            engine.update(state => {
                state.view.expanded[key] = !state.view.expanded[key]
            })
        },
        moveTicket(id, status) {
            let moved = false
            engine.update(state => {
                const ticket = state.tickets.find(item => item.id === id)
                if (!ticket) return
                ticket.status = status
                ticket.updatedAt = clock()
                moved = true
            })
            return moved
        },
        archiveTicket(id) {
            return board.moveTicket(id, "archived")
        },
        restoreTicket(id) {
            return board.moveTicket(id, "pending")
        },
        getTicket(id) {
            return engine.state.tickets.find(ticket => ticket.id === id)
        },
        flush() {
            return engine.flush()
        },
        prewarm() {
            return engine.prewarm()
        },
        dispose() {
            engine.dispose()
        }
    }

    return board
}

const boardRegistry = new Map<string, KanbanBoard>()

/**
 * Returns the process-wide shared board for a name. The same instance is handed
 * to every screen/view (board and detail), which is what makes a round-trip to
 * the detail page preserve the tuned view without manual saving.
 */
export function getKanbanBoard(options: KanbanBoardOptions = {}): KanbanBoard {
    const name = options.name ?? KANBAN_BOARD_NAME
    const existing = boardRegistry.get(name)
    if (existing) return existing
    const board = createKanbanBoard(options)
    boardRegistry.set(name, board)
    return board
}

/** Disposes and forgets all registry boards (test helper). */
export function resetKanbanBoardRegistry(): void {
    for (const board of boardRegistry.values()) {
        board.dispose()
    }
    boardRegistry.clear()
}

export interface KanbanGroup {
    key: string
    label: string
    tickets: KanbanTicket[]
}

const GROUP_LABELS: Record<KanbanGroupBy, Record<string, string>> = {
    status: { pending: "待处理", archived: "已归档" },
    priority: { low: "低优先级", normal: "普通", high: "高优先级", urgent: "紧急" },
    assignee: {},
    channel: { email: "邮件", chat: "在线聊天", web: "网页表单", phone: "电话" },
    none: {}
}

/** Groups the board tickets according to the persisted grouping mode. */
export function selectKanbanGroups(state: KanbanBoardState): KanbanGroup[] {
    const mode = state.view.groupBy
    if (mode === "none") {
        return [{ key: "all", label: "全部工单", tickets: [...state.tickets] }]
    }
    const order: string[] =
        mode === "status"
            ? ["pending", "archived"]
            : mode === "priority"
            ? ["urgent", "high", "normal", "low"]
            : []
    const buckets = new Map<string, KanbanTicket[]>()
    for (const ticket of state.tickets) {
        const key =
            mode === "status"
                ? ticket.status
                : mode === "priority"
                ? ticket.priority
                : mode === "assignee"
                ? ticket.assignee || "未分配"
                : ticket.channel || "unknown"
        const bucket = buckets.get(key)
        if (bucket) bucket.push(ticket)
        else buckets.set(key, [ticket])
    }
    const keys =
        order.length > 0
            ? [
                  ...order.filter(key => buckets.has(key)),
                  ...[...buckets.keys()].filter(key => !order.includes(key))
              ]
            : [...buckets.keys()]
    return keys.map(key => ({
        key,
        label: GROUP_LABELS[mode][key] ?? key,
        tickets: buckets.get(key)!
    }))
}

/** Small predicate covering the filter conditions that map to ticket fields. */
export function ticketMatchesFilters(ticket: KanbanTicket, filters: KanbanFilters): boolean {
    const keyword = typeof filters.keyword === "string" ? filters.keyword.trim().toLowerCase() : ""
    if (keyword && !`${ticket.id} ${ticket.title}`.toLowerCase().includes(keyword)) return false

    const ticketId =
        typeof filters.ticketId === "string" ? filters.ticketId.trim().toLowerCase() : ""
    if (ticketId && !ticket.id.toLowerCase().includes(ticketId)) return false

    const channel = filters.channel
    if (isArray(channel) && channel.length > 0 && !channel.includes(ticket.channel)) {
        return false
    }

    const priority = filters.priority
    if (isArray(priority) && priority.length > 0 && !priority.includes(ticket.priority)) {
        return false
    }

    const statusFilter = filters.statusFilter
    if (isArray(statusFilter) && statusFilter.length > 0 && !statusFilter.includes(ticket.status)) {
        return false
    }

    const assignee = filters.assignee
    if (isArray(assignee) && assignee.length > 0 && !assignee.includes(ticket.assignee)) {
        return false
    }

    if (filters.unreadOnly === true && !ticket.unread) return false
    if (filters.flaggedOnly === true && !ticket.flagged) return false
    if (filters.attachment === true && !(ticket.tags ?? []).includes("attachment")) return false
    return true
}

/** Returns tickets matching the persisted filter conditions. */
export function selectFilteredTickets(state: KanbanBoardState): KanbanTicket[] {
    return state.tickets.filter(ticket => ticketMatchesFilters(ticket, state.view.filters))
}
