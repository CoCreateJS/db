import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const count = Number(process.argv[2] ?? 10_000)
const modulePath = resolve(process.argv[3] ?? 'src/server/index.js')
const { default: DB } = await import(pathToFileURL(modulePath))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]
const runs = []

for (let run = 0; run < 3; run++) {
    const db = await DB.init({}, { prompt: false, persistence: false })
    const path = { organizationId: 'root-branch-benchmark', storage: 'bench', database: 'app', array: 'items' }
    const documents = Array.from({ length: count }, (_, rank) => ({
        uuid: `root-branch-bench-${rank}`,
        rank,
        duplicate: rank % 100,
        group: `group-${rank % 20}`
    }))
    const start = performance.now()
    const created = await db.execute({ ...path, execute: 'object.create', object: documents })
    if (!created.success || created.object.length !== count) throw new Error(created.error?.join('; ') || 'create count mismatch')
    const createMs = performance.now() - start

    const exactMs = []
    const rangeMs = []
    for (let i = 0; i < 5; i++) {
        const rank = Math.floor(count / 2)
        let exact, range
        for (let attempt = 0; attempt < 100; attempt++) {
            const before = performance.now()
            exact = await db.execute({ ...path, execute: 'object.read', filter: { query: { rank }, limit: 0 } })
            exactMs.push(performance.now() - before)
            if (exact.object?.length === 1) break
            await wait(20)
        }
        if (!exact?.success || exact.object.length !== 1 || exact.object[0].uuid !== `root-branch-bench-${rank}`)
            throw new Error(`exact parity failed: ${JSON.stringify(exact)}`)
        const before = performance.now()
        range = await db.execute({ ...path, execute: 'object.read', filter: {
            query: { rank: { $gte: rank, $lt: rank + 100 } }, limit: 0
        } })
        rangeMs.push(performance.now() - before)
        if (!range.success || range.object.length !== 100 || range.object[0].rank !== rank || range.object.at(-1).rank !== rank + 99)
            throw new Error(`range parity failed: ${JSON.stringify(range)}`)
    }
    runs.push({ createOpsPerSecond: count / (createMs / 1000), exactP50Ms: percentile(exactMs, .5),
        exactP95Ms: percentile(exactMs, .95), rangeP50Ms: percentile(rangeMs, .5),
        rangeP95Ms: percentile(rangeMs, .95), heapUsedBytes: process.memoryUsage().heapUsed,
        rssBytes: process.memoryUsage().rss })
    await db.trees.close()
}

const median = Object.fromEntries(Object.keys(runs[0]).map(key => [key,
    [...runs].sort((a, b) => a[key] - b[key])[1][key]]))
console.log(JSON.stringify({ count, modulePath, runs: 3, median }, null, 2))
