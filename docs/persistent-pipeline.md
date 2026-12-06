# Persistent pipelines

`createInventoryPipeline` runs an ordered sequence of async or sync steps and
stores a durable record after every state transition. It is useful when a cold
start, a killed process or a stale browser tab must resume a long-running
calculation without repeating already completed work.

```ts
import { autorun, createInventoryPipeline } from "mobx"

const count = createInventoryPipeline({
    name: "warehouse-month-end",
    steps: [
        {
            id: "count",
            run: async () => countEveryBox()
        },
        {
            id: "review",
            timeoutMs: 30_000,
            run: async ({ previous }) => reviewCount(previous)
        },
        {
            id: "report",
            run: async ({ values }) => buildDifferenceReport(values)
        }
    ]
})

autorun(() => {
    console.log(count.state.currentStepId, count.state.completedSteps)
})

const result = await count.run()
```

Important behaviour:

-   `run()` resumes at the first step that is not `completed`. Completed step
    values are restored from storage and are passed to later steps through
    `context.previous` and `context.values`.
-   A per-step checkpoint is written alongside the main document. If the main
    JSON is torn or unreadable, `repair()` rebuilds completed steps from those
    checkpoints. It never reruns a step that has a valid checkpoint.
-   A lease plus monotonic revisions prevents two tabs from advancing the same
    pipeline. The loser receives `status: "locked"` or `status: "conflict"` and
    cannot overwrite the winner's difference report.
-   Legacy documents that only stored `finalDifference`, `finalResult`, `diff`,
    `difference` or a previous `data` envelope are migrated. Missing steps are
    created in `pending` state with their configured `defaultValue`.
-   The step list can grow over time. Existing completed records are matched by
    step id, so expanding from four to six hundred steps does not invalidate the
    earlier counts.
-   `prewarm()` applies a newer document found in storage but never rolls local
    state back to an older revision.
