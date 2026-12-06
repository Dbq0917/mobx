import {
    createEmptyInventoryDocument,
    createInventoryEnvelope,
    createInventoryPipeline,
    INVENTORY_CHECKPOINT_MARKER,
    INVENTORY_LEASE_MARKER,
    INVENTORY_PIPELINE_FORMAT,
    INVENTORY_PIPELINE_MARKER,
    InventoryStepTimeoutError,
    MemoryPipelineStorage,
    type InventoryPipelineDocument,
    type InventoryStepDefinition
} from "../../src/mobx"

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

function countingSteps(
    overrides: {
        count?: InventoryStepDefinition
        review?: InventoryStepDefinition
        report?: InventoryStepDefinition
    } = {}
): InventoryStepDefinition[] {
    return [
        overrides.count ?? { id: "count", defaultValue: [] },
        overrides.review ?? { id: "review" },
        overrides.report ?? { id: "report" }
    ]
}

describe("persistent inventory pipeline", () => {
    test("a failed review resumes from review and never recounts completed boxes", async () => {
        const storage = new MemoryPipelineStorage()
        let countRuns = 0
        let reviewRuns = 0
        let reportRuns = 0
        let failReview = true

        const pipeline = createInventoryPipeline({
            name: "warehouse-retry",
            storage,
            steps: countingSteps({
                count: {
                    id: "count",
                    run: () => {
                        countRuns += 1
                        return Array.from({ length: 200 }, (_, index) => `box-${index + 1}`)
                    }
                },
                review: {
                    id: "review",
                    run: () => {
                        reviewRuns += 1
                        if (failReview) {
                            failReview = false
                            throw new Error("review stalled")
                        }
                        return { checked: 200 }
                    }
                },
                report: {
                    id: "report",
                    run: () => {
                        reportRuns += 1
                        return { difference: 0 }
                    }
                }
            })
        })

        const first = await pipeline.run()
        expect(first.status).toBe("failed")
        expect(first.nextStepId).toBe("review")
        expect(pipeline.state.currentStepId).toBe("review")
        expect(pipeline.getStep("count")?.state).toBe("completed")
        expect(pipeline.getStep("review")?.state).toBe("failed")
        expect(pipeline.getStep("count")?.value).toHaveLength(200)
        expect(countRuns).toBe(1)
        expect(reviewRuns).toBe(1)

        const second = await pipeline.run()
        expect(second.status).toBe("completed")
        expect(second.resumed).toBe(true)
        expect(second.completedSteps).toBe(3)
        expect(countRuns).toBe(1)
        expect(reviewRuns).toBe(2)
        expect(reportRuns).toBe(1)
        expect(pipeline.document.finalValue).toEqual({ difference: 0 })
    })

    test("a replacement process continues at the interrupted step", async () => {
        const storage = new MemoryPipelineStorage()
        let reviewRuns = 0

        const first = createInventoryPipeline({
            name: "warehouse-replacement",
            storage,
            steps: countingSteps({
                count: { id: "count", run: () => 200 },
                review: {
                    id: "review",
                    run: () => {
                        reviewRuns += 1
                        throw new Error("tablet process was killed during review")
                    }
                }
            })
        })
        const failed = await first.run()
        expect(failed.status).toBe("failed")
        expect(failed.nextStepId).toBe("review")
        expect(storage.getItem("warehouse-replacement")?.includes('"count"')).toBe(true)

        const replacement = createInventoryPipeline({
            name: "warehouse-replacement",
            storage,
            steps: countingSteps({
                count: {
                    id: "count",
                    run: () => {
                        throw new Error("count must not run again")
                    }
                },
                review: { id: "review", run: () => "reviewed" },
                report: { id: "report", run: () => "difference-report" }
            })
        })

        expect(replacement.getStep("count")?.state).toBe("completed")
        expect(replacement.getStep("count")?.value).toBe(200)
        expect(replacement.state.currentStepId).toBe("review")
        expect(replacement.getStep("review")?.state).toBe("failed")

        const resumed = await replacement.run()
        expect(resumed.status).toBe("completed")
        expect(resumed.resumed).toBe(true)
        expect(reviewRuns).toBe(1)
        expect(replacement.document.finalValue).toBe("difference-report")
    })

    test("only one of two simultaneously opened inventories moves forward", async () => {
        const storage = new MemoryPipelineStorage()
        const gate = deferred<string>()
        let firstCountRuns = 0
        let secondCountRuns = 0

        const first = createInventoryPipeline({
            name: "warehouse-race",
            storage,
            originId: "supervisor-a",
            steps: countingSteps({
                count: {
                    id: "count",
                    run: async () => {
                        firstCountRuns += 1
                        return gate.promise
                    }
                },
                review: { id: "review", run: () => "reviewed" },
                report: { id: "report", run: () => "published" }
            })
        })
        const second = createInventoryPipeline({
            name: "warehouse-race",
            storage,
            originId: "supervisor-b",
            steps: countingSteps({
                count: {
                    id: "count",
                    run: () => {
                        secondCountRuns += 1
                        return "b-counted"
                    }
                },
                review: { id: "review", run: () => "b-reviewed" },
                report: { id: "report", run: () => "b-published" }
            })
        })

        const firstRun = first.run()
        const secondRun = await second.run()
        expect(secondRun.status).toBe("locked")
        expect(secondCountRuns).toBe(0)

        gate.resolve("counted")
        const firstResult = await firstRun
        expect(firstResult.status).toBe("completed")
        expect(firstCountRuns).toBe(1)
        expect(JSON.parse(storage.getItem("warehouse-race") as string).payload.finalValue).toBe(
            "published"
        )
    })

    test("recognizes a legacy document that only kept the final difference", () => {
        const storage = new MemoryPipelineStorage()
        const reports: unknown[] = []
        storage.setItem(
            "warehouse-legacy-final",
            JSON.stringify({
                version: 1,
                revision: 9,
                updatedAt: 1234,
                finalDifference: 42
            })
        )

        const pipeline = createInventoryPipeline({
            name: "warehouse-legacy-final",
            storage,
            now: () => 2000,
            steps: [
                { id: "count", defaultValue: [] },
                { id: "review", defaultValue: null },
                { id: "report", defaultValue: 0 },
                { id: "archive", defaultValue: false }
            ],
            onLoadReport: report => reports.push(report)
        })

        expect(reports).toContainEqual(expect.objectContaining({ status: "migrated" }))
        expect(pipeline.revision).toBe(9)
        expect(pipeline.document.finalValue).toBe(42)
        expect(pipeline.document.stageIds).toEqual(["count", "review", "report", "archive"])
        expect(pipeline.document.records.count.state).toBe("pending")
        expect(pipeline.document.records.count.defaultValue).toEqual([])
        expect(pipeline.document.records.review.defaultValue).toBeNull()
        expect(pipeline.state.nextStepId).toBe("count")
    })

    test("expanding from four to six hundred steps keeps the old counts and fills defaults", () => {
        const storage = new MemoryPipelineStorage()
        const oldStages = ["step-1", "step-2", "step-3", "step-4"]
        const oldRecords: Record<string, unknown> = {}
        oldStages.forEach((id, index) => {
            oldRecords[id] = {
                id,
                index,
                state: "completed",
                attempts: 1,
                value: `counted-${index + 1}`
            }
        })
        storage.setItem(
            "warehouse-expanded",
            JSON.stringify({
                id: "warehouse-expanded",
                stageIds: oldStages,
                records: oldRecords,
                complete: true,
                finalValue: "counted-4"
            })
        )

        const steps = Array.from({ length: 600 }, (_, index) => ({
            id: `step-${index + 1}`,
            defaultValue: `default-${index + 1}`
        }))
        const pipeline = createInventoryPipeline({
            name: "warehouse-expanded",
            storage,
            steps
        })

        expect(pipeline.document.stageIds).toHaveLength(600)
        expect(pipeline.document.records["step-1"].value).toBe("counted-1")
        expect(pipeline.document.records["step-4"].value).toBe("counted-4")
        expect(pipeline.document.records["step-5"].state).toBe("pending")
        expect(pipeline.document.records["step-5"].defaultValue).toBe("default-5")
        expect(pipeline.document.records["step-600"].defaultValue).toBe("default-600")
        expect(pipeline.document.complete).toBe(false)
        expect(pipeline.state.nextStepId).toBe("step-5")
    })

    test("corrupt storage is repaired from per-step checkpoints without recounting", async () => {
        const storage = new MemoryPipelineStorage()
        let countRuns = 0
        let reviewRuns = 0

        const first = createInventoryPipeline({
            name: "warehouse-repair",
            storage,
            steps: countingSteps({
                count: {
                    id: "count",
                    run: () => {
                        countRuns += 1
                        return 200
                    }
                },
                review: {
                    id: "review",
                    run: () => {
                        reviewRuns += 1
                        throw new Error("review interrupted")
                    }
                }
            })
        })
        const failed = await first.run()
        expect(failed.status).toBe("failed")
        expect(first.getStep("count")?.state).toBe("completed")
        expect(storage.getItem("warehouse-repair:checkpoint:count")).toContain(
            INVENTORY_CHECKPOINT_MARKER
        )

        storage.setItem("warehouse-repair", '{"revision":7,"payload":{')

        const reports: unknown[] = []
        const repaired = createInventoryPipeline({
            name: "warehouse-repair",
            storage,
            steps: countingSteps({
                count: {
                    id: "count",
                    run: () => {
                        throw new Error("count must come from the checkpoint")
                    }
                },
                review: {
                    id: "review",
                    run: () => {
                        reviewRuns += 1
                        return "reviewed-after-repair"
                    }
                },
                report: { id: "report", run: () => "difference-after-repair" }
            }),
            onLoadReport: report => reports.push(report)
        })

        expect(reports).toContainEqual(
            expect.objectContaining({ status: "repaired", recoveredSteps: 2 })
        )
        expect(repaired.getStep("count")?.state).toBe("completed")
        expect(repaired.getStep("count")?.value).toBe(200)
        expect(repaired.getStep("review")?.state).toBe("failed")
        expect(countRuns).toBe(1)
        expect(JSON.parse(storage.getItem("warehouse-repair") as string).marker).toBe(
            INVENTORY_PIPELINE_MARKER
        )

        const result = await repaired.run()
        expect(result.status).toBe("completed")
        expect(countRuns).toBe(1)
        expect(reviewRuns).toBe(2)
        expect(repaired.document.finalValue).toBe("difference-after-repair")
    })

    test("a hanging review is bounded by its timeout and remains resumable", async () => {
        const storage = new MemoryPipelineStorage()
        const hanging = deferred<string>()
        let countRuns = 0

        const pipeline = createInventoryPipeline({
            name: "warehouse-timeout",
            storage,
            steps: countingSteps({
                count: {
                    id: "count",
                    run: () => {
                        countRuns += 1
                        return 200
                    }
                },
                review: {
                    id: "review",
                    timeoutMs: 20,
                    run: () => hanging.promise
                },
                report: { id: "report", run: () => "published" }
            })
        })

        const result = await pipeline.run()
        expect(result.status).toBe("failed")
        expect(result.nextStepId).toBe("review")
        expect(result.error).toBeInstanceOf(InventoryStepTimeoutError)
        expect(pipeline.getStep("count")?.state).toBe("completed")
        expect(pipeline.getStep("review")?.state).toBe("failed")
        expect(countRuns).toBe(1)
        hanging.resolve("too late")
    })

    test("prewarm adopts a warmer document but refuses to roll back to an older one", () => {
        const storage = new MemoryPipelineStorage()
        const pipeline = createInventoryPipeline({
            name: "warehouse-prewarm",
            storage,
            now: () => 100,
            steps: [{ id: "count" }, { id: "review" }, { id: "report" }]
        })

        const warmer = createEmptyInventoryDocument("warehouse-prewarm", [
            { id: "count", label: "count" },
            { id: "review", label: "review" },
            { id: "report", label: "report" }
        ])
        warmer.records.count.state = "completed"
        warmer.records.count.value = 200
        warmer.complete = false
        storage.setItem(
            "warehouse-prewarm",
            JSON.stringify(createInventoryEnvelope(warmer, 5, 5000, "warmer", 2))
        )

        expect(pipeline.prewarm().status).toBe("restored")
        expect(pipeline.revision).toBe(5)
        expect(pipeline.getStep("count")?.value).toBe(200)

        const stale: InventoryPipelineDocument = {
            id: "warehouse-prewarm",
            stageIds: ["count", "review", "report"],
            records: {
                count: { id: "count", index: 0, state: "completed", attempts: 1, value: 1 },
                review: { id: "review", index: 1, state: "pending", attempts: 0 },
                report: { id: "report", index: 2, state: "pending", attempts: 0 }
            },
            complete: false
        }
        storage.setItem(
            "warehouse-prewarm",
            JSON.stringify(createInventoryEnvelope(stale, 2, 1, "stale", 2))
        )

        pipeline.prewarm()
        expect(pipeline.revision).toBe(5)
        expect(pipeline.getStep("count")?.value).toBe(200)
    })

    test("a newer wire format is reported incompatible and left untouched", async () => {
        const storage = new MemoryPipelineStorage()
        const future = JSON.stringify({
            marker: INVENTORY_PIPELINE_MARKER,
            format: INVENTORY_PIPELINE_FORMAT + 1,
            schemaVersion: 5,
            revision: 11,
            writerId: "future-build",
            payload: { records: {} }
        })
        storage.setItem("warehouse-future", future)
        const reports: unknown[] = []

        const pipeline = createInventoryPipeline({
            name: "warehouse-future",
            storage,
            steps: [{ id: "count" }],
            onLoadReport: report => reports.push(report)
        })

        expect(reports).toContainEqual(expect.objectContaining({ status: "incompatible" }))
        expect((await pipeline.run()).status).toBe("incompatible")
        expect(storage.getItem("warehouse-future")).toBe(future)
    })

    test("storage keeps the lease marker separate from the inventory document", async () => {
        const storage = new MemoryPipelineStorage()
        const gate = deferred<string>()
        const pipeline = createInventoryPipeline({
            name: "warehouse-lease",
            storage,
            steps: [
                {
                    id: "count",
                    run: () => gate.promise
                }
            ]
        })

        const run = pipeline.run()
        expect(storage.getItem("warehouse-lease:lease")).toContain(INVENTORY_LEASE_MARKER)
        gate.resolve("done")
        await run
        expect(storage.getItem("warehouse-lease:lease")).toBeNull()
    })
})
