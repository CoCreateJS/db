import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { performance } from 'node:perf_hooks'
import { waitForIndex } from '../shared/wait-for-index.mjs'
import { createGroupingFixture } from './fixtures/grouping-10000.mjs'
import { createProjectionFixture } from './fixtures/projection-10000.mjs'
import { createServerAffinityFixture, leastLoadedServers } from './fixtures/server-affinity-10000.mjs'
import { benchmarkOrganizationId } from '../../fixtures/organizations.mjs'
import { treeContexts } from '../../../src/server/trees/tree/context.js'

const queryMetrics = { active: false, sortMs: 0, groupMs: 0, projectionMs: 0 }
globalThis.__cocreateQueryBenchMetrics = queryMetrics
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier !== '@cocreate/utils') return nextResolve(specifier, context)
        const resolved = nextResolve(specifier, context)
        const url = JSON.stringify(resolved.url)
        const source = `
            import * as base from ${url};
            export * from ${url};
            const metrics = () => globalThis.__cocreateQueryBenchMetrics;
            export const sortData = (...args) => {
                const state = metrics(), start = state?.active ? performance.now() : 0;
                try { return base.sortData(...args); }
                finally { if (state?.active) state.sortMs += performance.now() - start; }
            };
            export const compileGroup = (...args) => {
                const match = base.compileGroup(...args);
                return (...values) => {
                    const state = metrics(), start = state?.active ? performance.now() : 0;
                    try { return match(...values); }
                    finally { if (state?.active) state.groupMs += performance.now() - start; }
                };
            };
            export const compileKey = (...args) => {
                const project = base.compileKey(...args);
                return (...values) => {
                    const state = metrics(), start = state?.active ? performance.now() : 0;
                    try { return project(...values); }
                    finally { if (state?.active) state.projectionMs += performance.now() - start; }
                };
            };
        `
        return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
    }
})
const { createRuntime } = await import('../../../test-support/runtime.mjs')

const concurrency = 4
const samples = 40
const pageSize = 100
const scope = { organizationId: benchmarkOrganizationId(0), storage: 'bench', database: 'app', array: 'records' }
const percentile = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]
}
const projectGroup = record => ({
    uuid: record.uuid, rank: record.rank,
    cluster: { id: record.cluster.id }, profile: { city: record.profile.city }
})
const projectProjection = record => ({
    uuid: record.uuid, rank: record.rank,
    location: { cluster: record.location.cluster }, metrics: { score: record.metrics.score }
})

async function measuredQuery(runtime, base, { label, filter, expectedCount, expectedRows, validateStored }) {
    const latencies = new Array(samples)
    let completed = 0
    const started = performance.now()
    for (let offset = 0; offset < samples; offset += concurrency) {
        await Promise.all(Array.from({ length: Math.min(concurrency, samples - offset) }, async (_, index) => {
            const began = performance.now()
            const result = await runtime.execute({ ...base, execute: 'object.read', filter })
            latencies[offset + index] = performance.now() - began
            assert.equal(result.success, true, `${label}: ${result.error?.join('; ')}`)
            assert.equal(result.filter.count, expectedCount, `${label}: grouped/query count`)
            assert.deepEqual(result.object, expectedRows, `${label}: returned rows`)
            assert.ok(result.awareness.length >= expectedRows.length, `${label}: Awareness references`)
            for (const row of expectedRows) assert.ok(result.awareness.includes(row.uuid), `${label}: missing full UUID awareness`)
            completed++
        }))
    }
    const durationMs = performance.now() - started
    queryMetrics.active = false
    const totalRequestDurationMs = latencies.reduce((sum, value) => sum + value, 0)
    await validateStored?.()
    return {
        label, requests: completed, durationMs,
        totalRequestDurationMs,
        operationsPerSecond: completed / (durationMs / 1000),
        averageLatencyMs: latencies.reduce((sum, value) => sum + value, 0) / latencies.length,
        p50LatencyMs: percentile(latencies, .50),
        p95LatencyMs: percentile(latencies, .95),
        p99LatencyMs: percentile(latencies, .99),
        rssMiB: process.memoryUsage().rss / 1048576,
        heapUsedMiB: process.memoryUsage().heapUsed / 1048576
    }
}

async function runQueryFixture(name, records, groupKey, expectedProjection) {
    const runtime = await createRuntime(undefined, {
        persistence: false, mode: 'adaptive',
        config: { persistence: { enabled: false }, root: { length: 64 } }
    })
    const base = { ...scope, array: name }
    try {
        const storedRecords = []
        for (let offset = 0; offset < records.length; offset += 500) {
            const created = await runtime.execute({ ...base, execute: 'object.create', object: records.slice(offset, offset + 500) })
            assert.equal(created.success, true, `${name}: fixture creation ${created.error?.join('; ')}`)
            storedRecords.push(...created.object)
        }
        await Promise.all(['active', 'rank', groupKey,
            name === 'grouping' ? 'profile.city' : 'metrics.score'].map(key => storedRecords[0].getIndex(key)))
        await waitForIndex(runtime, { timeoutMs: 60_000 })

        const groupValue = record => name === 'grouping' ? record.cluster.id : record.location.cluster
        const active = storedRecords.filter(record => record.active).sort((a, b) => a.rank - b.rank)
        const firstPage = active.slice(0, pageSize)
        const selected = new Map()
        for (const record of active) if (!selected.has(groupValue(record))) selected.set(groupValue(record), record)
        const grouped = [...selected.values()].sort((a, b) => a.rank - b.rank)
        const inclusion = name === 'grouping'
            ? { uuid: 1, rank: 1, 'cluster.id': 1, 'profile.city': 1 }
            : { uuid: 1, rank: 1, 'location.cluster': 1, 'metrics.score': 1 }
        const expectedProjected = firstPage.map(expectedProjection)
        const expectedGroupedProjected = grouped.map(expectedProjection)
        const shared = { query: { active: true }, sort: [{ key: 'rank', direction: 'asc' }], limit: pageSize }
        const modes = [
            { label: `${name}:ordinary`, filter: shared, count: active.length, rows: firstPage },
            { label: `${name}:group`, filter: { ...shared, group: { key: groupKey, limit: 1 } }, count: grouped.length, rows: grouped },
            { label: `${name}:projection`, filter: { ...shared, key: inclusion }, count: active.length, rows: expectedProjected },
            { label: `${name}:group+projection`, filter: { ...shared, group: { key: groupKey, limit: 1 }, key: inclusion }, count: grouped.length, rows: expectedGroupedProjected }
        ]
        const results = []
        for (const mode of modes) results.push(await measuredQuery(runtime, base, {
            ...mode,
            expectedCount: mode.count,
            expectedRows: mode.rows,
            validateStored: async () => {
                const source = storedRecords[1]
                const full = await runtime.execute({ ...base, execute: 'object.read', object: { uuid: source.uuid } })
                assert.deepEqual(full.object[0], source, `${name}: projection changed the stored object`)
            }
        }))
        return { fixture: name, records: records.length, concurrency, samplesPerMode: samples, results }
    } finally {
        await runtime.trees.close()
        await runtime.persistence?.idle()
    }
}

async function runAffinityFixture() {
    const records = createServerAffinityFixture()
    const expected = leastLoadedServers(records)
    const runtime = await createRuntime(undefined, {
        persistence: false, mode: 'adaptive',
        config: { persistence: { enabled: false }, root: { length: 64 } }
    })
    const base = { ...scope, array: 'servers' }
    try {
        const storedRecords = []
        for (let offset = 0; offset < records.length; offset += 500) {
            const created = await runtime.execute({ ...base, execute: 'object.create', object: records.slice(offset, offset + 500) })
            assert.equal(created.success, true, `affinity fixture creation: ${created.error?.join('; ')}`)
            storedRecords.push(...created.object)
        }
        await Promise.all(['load', 'cluster'].map(key => storedRecords[0].getIndex(key)))
        await waitForIndex(runtime, { timeoutMs: 60_000 })
        const entry = runtime.trees.organizations.get(scope.organizationId)
        const tree = entry.trees.get(storedRecords[0].parent)
        const context = treeContexts.get(tree)
        const traversedIndexEntries = []
        for await (const row of context.range('_tree', 'string', { min: 'object', max: 'object' }))
            traversedIndexEntries.push(row.uuid)
        assert.equal(traversedIndexEntries.length, 10_000, 'primary root index cardinality')
        const countIndexEntries = async (key, type) => {
            let count = 0
            for await (const _entry of context.range(key, type)) count++
            return count
        }
        const sortIndexEntries = await countIndexEntries('load', 'number')
        const groupIndexEntries = await countIndexEntries('cluster', 'string')
        const expectedUuids = new Set(storedRecords.map(record => record.uuid))
        const originalGet = Map.prototype.get
        let documentsHydrated = 0
        let returnedDocuments = 0
        let iteratorMs = 0
        const originalGetLeaves = context.getLeaves
        context.getLeaves = function(...args) {
            const iterator = originalGetLeaves(...args)
            return {
                [Symbol.asyncIterator]() { return this },
                async next() {
                    const started = performance.now()
                    const result = await iterator.next()
                    if (queryMetrics.active) iteratorMs += performance.now() - started
                    if (!result.done && queryMetrics.active) returnedDocuments++
                    return result
                },
                async return() { return iterator.return?.() ?? { done: true } }
            }
        }
        Map.prototype.get = function(key) {
            const value = originalGet.call(this, key)
            if (queryMetrics.active && expectedUuids.has(key) && value?.uuid === key && value?._tree === 'object')
                documentsHydrated++
            return value
        }
        queryMetrics.sortMs = queryMetrics.groupMs = queryMetrics.projectionMs = 0
        const started = performance.now()
        queryMetrics.active = true
        let result
        try {
            result = await measuredQuery(runtime, base, {
                label: 'server-affinity:least-load-per-cluster',
                filter: {
                    sort: [{ key: 'load', direction: 'asc' }],
                    group: { key: 'cluster', limit: 1 },
                    key: { uuid: 1, cluster: 1, load: 1 },
                    limit: 0
                },
                expectedCount: 100,
                expectedRows: expected.map(({ uuid, cluster, load }) => ({ uuid, cluster, load })),
                validateStored: async () => {
                    const all = await runtime.execute({ ...base, execute: 'object.read', filter: { sort: [{ key: 'uuid' }], limit: 0 } })
                    assert.equal(all.object.length, 10_000)
                    assert.deepEqual(all.object, [...storedRecords].sort((a, b) => a.uuid.localeCompare(b.uuid)),
                        'affinity query must preserve every complete stored server')
                }
            })
        } finally {
            queryMetrics.active = false
            Map.prototype.get = originalGet
            context.getLeaves = originalGetLeaves
        }
        const queryDurationMs = result.totalRequestDurationMs
        const samplesPerMode = result.requests
        const completeDocumentsHydratedPerRequest = documentsHydrated / samplesPerMode
        const groupIndexUsed = completeDocumentsHydratedPerRequest < traversedIndexEntries.length
        result.instrumentation = {
            indexEntriesTraversedPerRequest: traversedIndexEntries.length + sortIndexEntries +
                (groupIndexUsed ? groupIndexEntries : 0),
            indexEntryScansPerRequest: {
                root: traversedIndexEntries.length,
                sort: sortIndexEntries,
                group: groupIndexUsed ? groupIndexEntries : 0
            },
            candidateUuidsSelected: traversedIndexEntries.length,
            completeDocumentsHydratedPerRequest,
            resultDocumentsPerRequest: returnedDocuments / samplesPerMode,
            sortingMsPerRequest: queryMetrics.sortMs / samplesPerMode,
            groupingMsPerRequest: queryMetrics.groupMs / samplesPerMode,
            projectionMsPerRequest: queryMetrics.projectionMs / samplesPerMode,
            responseConstructionAndDispatchMsPerRequest: Math.max(0, queryDurationMs - iteratorMs) / samplesPerMode,
            queryIteratorMsPerRequest: iteratorMs / samplesPerMode,
            samples: samplesPerMode,
            queryDurationMs
        }
        return { fixture: 'server-affinity', records: records.length, clusters: 100, concurrency, samplesPerMode: samples, result }
    } finally {
        await runtime.trees.close()
        await runtime.persistence?.idle()
    }
}

const results = []
if (process.env.COCREATE_AFFINITY_ONLY !== '1') {
    results.push(await runQueryFixture('grouping', createGroupingFixture(), 'cluster.id', projectGroup))
    results.push(await runQueryFixture('projection', createProjectionFixture(), 'location.cluster', projectProjection))
}
results.push(await runAffinityFixture())
console.log(JSON.stringify({ node: process.version, persistence: 'disabled; hot in-memory query measurement', results,
    peakRssMiB: process.resourceUsage().maxRSS / 1024 }, null, 2))
