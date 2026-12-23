import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { once } from 'node:events'
import { benchmarkUuid, createBenchmarkRecord, lifecycleRoot } from '../fixtures/lifecycle.mjs'
import { standardWorkloads } from './shared/workloads.mjs'

const script = fileURLToPath(import.meta.url)
const currentRepo = resolve(dirname(script), '../..')
const baselineRepo = resolve(process.env.COCREATE_DB_BENCH_BASELINE ?? '/tmp/db-before-persistence')
const count = Math.max(1, Number(process.env.COCREATE_DB_BENCH_OPERATIONS ?? 100_000))
const trialCount = Math.max(1, Number(process.env.COCREATE_DB_BENCH_TRIALS ?? 3))
const concurrency = 4
const batchSize = 1000
const resultDirectory = resolve(process.env.COCREATE_DB_BENCH_OUTPUT ?? join(currentRepo, 'test/benchmarks/providers/cocreatedb/results/detailed-100k'))

const scenarioNames = [
    'create-unique', 'update-uuid', 'delete-uuid', 'read-uuid', 'read-multiple-uuid',
    'equality', 'nested-equality', 'numeric-range', 'non-indexed-search', 'and', 'or', 'sort-pagination'
]
const workloadSpecifications = {
    'create-unique': 'UUID-backed create into an empty primary, with _id retained as application data',
    'update-uuid': `UUID update with $inc.revision over ${count.toLocaleString()} preseeded records`,
    'delete-uuid': `UUID delete over ${count.toLocaleString()} preseeded records`,
    'read-uuid': 'fixed midpoint UUID, one returned object',
    'read-multiple-uuid': 'direct UUID array, 100 fixed IDs and 100 returned objects',
    equality: 'group=group-3, 10% selectivity, limit 100 and 100 returned',
    'nested-equality': 'profile.team=team-7, 5% selectivity, limit 100 and 100 returned',
    'numeric-range': 'rank in [40%,60%), 20% selectivity, limit 100 and 100 returned',
    'non-indexed-search': 'payload search for needle, 128-record scan fixture, about 10% selectivity, limit 12 and 12 returned',
    and: 'group-4 AND active=true, 10% selectivity, limit 100 and 100 returned',
    or: 'group-1 OR group-8, 20% selectivity, limit 100 and 100 returned',
    'sort-pagination': 'group-3 over a 1k fixture, descending rank, offset 25, limit 50 and 50 returned'
}
const selectedScenarios = (process.env.COCREATE_DB_BENCH_SCENARIOS ?? scenarioNames.join(',')).split(',').filter(Boolean)
if (selectedScenarios.some(scenario => !scenarioNames.includes(scenario)))
    throw new Error(`Unknown scenario in COCREATE_DB_BENCH_SCENARIOS: ${selectedScenarios.find(scenario => !scenarioNames.includes(scenario))}`)

const makeRecord = (rank, size, organizationId) => {
    const value = createBenchmarkRecord(rank, size, organizationId)
    value.payload += rank % 10 === 3 ? ' needle' : ' other'
    return value
}

function countFsFor(roots) {
    const counts = Object.create(null)
    const originals = new Map()
    for (const method of ['open', 'mkdir', 'writeFile', 'rename', 'unlink', 'truncate', 'stat', 'readdir', 'readFile', 'opendir']) {
        const original = fs[method]
        originals.set(method, original)
        fs[method] = async (...args) => {
            const paths = args.slice(0, method === 'rename' ? 2 : 1).map(String)
            const tracked = paths.some(path => roots.some(root => path.startsWith(root)))
            if (tracked) counts[method] = (counts[method] ?? 0) + 1
            const value = await original(...args)
            if (tracked && method === 'open') for (const operation of ['read', 'write', 'truncate']) {
                const native = value[operation]?.bind(value)
                if (!native) continue
                value[operation] = async (...values) => {
                    counts[`handle.${operation}`] = (counts[`handle.${operation}`] ?? 0) + 1
                    if (operation === 'write' && (Buffer.isBuffer(values[0]) ? values[0].byteLength :
                        typeof values[0] === 'string' ? Buffer.byteLength(values[0]) : values[0]?.byteLength) === 1 && paths[0].endsWith('.log'))
                        counts['handle.invalidationWrite'] = (counts['handle.invalidationWrite'] ?? 0) + 1
                    return native(...values)
                }
            }
            return value
        }
    }
    syncBuiltinESMExports()
    return { counts, originals }
}

function diffCounts(counts, before) {
    return Object.fromEntries([...new Set([...Object.keys(counts), ...Object.keys(before)])]
        .map(key => [key, (counts[key] ?? 0) - (before[key] ?? 0)]).filter(([, value]) => value))
}

function fsSnapshot(root, originals) {
    const result = { files: 0, bytes: 0, logs: [] }
    async function walk(directory) {
        for (const entry of await originals.get('readdir')(directory, { withFileTypes: true }).catch(() => [])) {
            const path = join(directory, entry.name)
            if (entry.isDirectory()) await walk(path)
            else {
                let size
                try { size = (await originals.get('stat')(path)).size }
                catch (error) { if (error.code === 'ENOENT') continue; throw error }
                result.files++; result.bytes += size
                if (entry.name.endsWith('.log')) result.logs.push({ path: path.slice(root.length + 1), bytes: size })
            }
        }
    }
    return walk(root).then(() => result)
}

const scopeFor = size => ({ ...lifecycleRoot(size), array: 'records' })
const responseCheck = (response, label) => {
    if (!response || response.success === false) throw new Error(`${label}: ${response?.error?.join('; ') ?? 'request failed'}`)
    return response
}
async function closeForBenchmark(db) {
    if (typeof db?.trees?.close === 'function') {
        await db.trees.close()
        if (db.persistence?.idle) await db.persistence.idle()
        else await db.persistence?.close?.()
    } else await db?.close?.()
}

function makeReadRequest(scenario, scope, size, sequence) {
    const workloads = standardWorkloads(size)
    const limit = scenario === 'sort-pagination' ? 50 : Math.max(1, Math.min(100, Math.floor(size * (scenario === 'nested-equality' ? .05 : ['numeric-range', 'or'].includes(scenario) ? .2 : scenario === 'read-multiple-uuid' ? 1 : .1))))
    const filter = (query, extra = {}) => ({ ...scope, execute: 'object.read', filter: { query, limit, ...extra } })
    switch (scenario) {
        case 'read-uuid': return { ...scope, execute: 'object.read', object: { uuid: benchmarkUuid(Math.floor(size / 2)) } }
        case 'read-multiple-uuid': {
            const first = 0
            return { ...scope, execute: 'object.read', object: Array.from({ length: 100 }, (_, offset) => ({ uuid: benchmarkUuid(first + offset) })) }
        }
        case 'equality': return filter({ group: workloads.equality.value })
        case 'nested-equality': return filter({ 'profile.team': workloads.nestedEquality.value })
        case 'numeric-range': return filter({ rank: { $gte: workloads.numericRange.lower, $lt: workloads.numericRange.upper } })
        case 'non-indexed-search': return filter({}, { search: { value: 'needle', operator: 'or' } })
        case 'and': return filter({ $and: [{ group: workloads.and.group }, { active: workloads.and.active }] })
        case 'or': return filter({ $or: workloads.or.groups.map(group => ({ group })) })
        case 'sort-pagination': return filter({ $and: [{ rank: { $gte: size - 1000 } }, { group: workloads.equality.value }] }, {
            sort: [{ key: 'rank', direction: 'desc' }], index: 25
        })
        default: throw new Error(`Unknown read scenario ${scenario}`)
    }
}

function expectedReadCount(scenario, size) {
    if (scenario === 'read-uuid') return 1
    if (scenario === 'sort-pagination') return 50
    return Math.max(1, Math.min(100, Math.floor(size * (scenario === 'nested-equality' ? .05 : ['numeric-range', 'or'].includes(scenario) ? .2 : scenario === 'read-multiple-uuid' ? 1 : .1))))
}

function validateRead(scenario, response, size, sequence = 0) {
    responseCheck(response, scenario)
    const rows = response.object ?? []
    assert.equal(rows.length, expectedReadCount(scenario, size), `${scenario} returned row count`)
    if (scenario === 'read-uuid') assert.equal(rows[0].uuid, benchmarkUuid(Math.floor(size / 2)))
    if (scenario === 'read-multiple-uuid') {
        const first = 0
        const expected = new Set(Array.from({ length: 100 }, (_, offset) => benchmarkUuid(first + offset)))
        assert.ok(rows.every(row => expected.has(row.uuid)), 'multiple UUID result membership')
    }
    if (scenario === 'equality') assert.ok(rows.every(row => row.group === 'group-3'))
    if (scenario === 'nested-equality') assert.ok(rows.every(row => row.profile?.team === 'team-7'))
    if (scenario === 'numeric-range') assert.ok(rows.every(row => row.rank >= size * .4 && row.rank < size * .6))
    if (scenario === 'non-indexed-search') assert.ok(rows.every(row => row.payload.includes('needle')))
    if (scenario === 'and') assert.ok(rows.every(row => row.group === 'group-4' && row.active === true))
    if (scenario === 'or') assert.ok(rows.every(row => row.group === 'group-1' || row.group === 'group-8'))
    if (scenario === 'sort-pagination') {
        assert.ok(rows.every(row => row.group === 'group-3' && row.rank >= size - 1000))
        for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].rank > rows[i].rank, 'descending rank order')
    }
}

async function loadDatabase(repo, directory, organizationId, persistenceMode = 'full') {
    const source = pathToFileURL(join(repo, 'src/server/index.js')).href
    const contextSource = pathToFileURL(join(repo, 'src/server/context.js')).href
    const [{ default: DB }, { databaseRuntimes }] = await Promise.all([import(source), import(contextSource)])
    let persistence, trace
    const config = { persistence: { path: directory, ...(persistenceMode === 'disabled' ? { enabled: false } : {}) } }
    if (persistenceMode !== 'disabled') {
        let persistenceSource
        try {
            for (const candidate of ['src/server/persistence.js', 'src/server/persistence/index.js']) {
                try { await fs.access(join(repo, candidate)); persistenceSource = candidate; break }
                catch (error) { if (error.code !== 'ENOENT') throw error }
            }
            if (!persistenceSource) throw Object.assign(new Error('Persistence module not found'), { code: 'ENOENT' })
            const { init } = await import(pathToFileURL(join(repo, persistenceSource)))
            const disk = await init({ directory })
            trace = { enabled: false, pending: new Set(), latencies: [], firstSubmissionAt: undefined, lastAppendAt: undefined }
            trace.waitForAppends = async () => {
                while (trace.pending.size) await Promise.allSettled([...trace.pending])
            }
            persistence = {
                execute(request) {
                    if (!trace.enabled || !['write', 'delete'].includes(request.operation)) return disk.execute(request)
                    const started = performance.now()
                    trace.firstSubmissionAt ??= started
                    const task = Promise.resolve().then(() => disk.execute(request)).then(value => {
                        trace.lastAppendAt = performance.now()
                        trace.latencies.push(trace.lastAppendAt - started)
                        return value
                    })
                    trace.pending.add(task)
                    task.finally(() => trace.pending.delete(task)).catch(() => {})
                    return task
                },
                waitForAppends: trace.waitForAppends,
                idle: () => disk.idle ? disk.idle() : disk.close()
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error
        }
    }
    const db = await DB.init({}, { prompt: false, config: { ...config, root: { length: 64 } }, ...(persistenceMode === 'disabled' ? {} : { persistence }) })
    const runtime = databaseRuntimes.get(db)
    if (trace) runtime.persistenceTrace = trace
    return { db, runtime, organizationId, persistenceTrace: trace }
}

async function waitForIndex(runtime) {
    const deadline = performance.now() + 600_000
    while (runtime.pendingIndexCount) {
        if (performance.now() > deadline) throw new Error(`Index work did not drain (${runtime.pendingIndexCount} pending)`)
        await new Promise(resolve => setTimeout(resolve, 1))
    }
}

async function waitForMaterialized(directory, originals) {
    const deadline = performance.now() + 60_000
    let settled = 0
    while (settled < 3) {
        const { logs } = await fsSnapshot(directory, originals)
        settled = logs.every(log => log.bytes === 0) ? settled + 1 : 0
        if (performance.now() > deadline) throw new Error('Prepopulation persistence did not drain')
        if (settled < 3) await new Promise(resolve => setTimeout(resolve, 10))
    }
}

async function seed(db, scope, size, organizationId) {
    const hash = createHash('sha256')
    hash.update('[')
    let first = true
    for (let offset = 0; offset < size; offset += batchSize) {
        const records = Array.from({ length: Math.min(batchSize, size - offset) }, (_, index) => makeRecord(offset + index, size, organizationId))
        for (const record of records) {
            if (!first) hash.update(',')
            first = false
            hash.update(JSON.stringify(record))
        }
        const response = responseCheck(await db.execute({ ...scope, execute: 'object.create', object: records }), `seed ${offset}`)
        assert.equal(response.object.length, records.length)
        if ((offset + records.length) % 10_000 === 0 || offset + records.length === size)
            process.stdout.write(`BENCH_CHILD stage=prepopulate completed=${offset + records.length} total=${size}\n`)
    }
    hash.update(']')
    return hash.digest('hex')
}

async function runChild({ repo, scenario, trial, persistenceMode = 'full' }) {
    const directory = await fs.mkdtemp(join(tmpdir(), `cocreate-detailed-${scenario}-`))
    const io = countFsFor([directory])
    const ioStart = () => ({ ...io.counts })
    // Search without an indexed predicate is a full candidate scan. Keep its
    // independent fixture small so 100,000 requests remain practical while
    // preserving the same search operator and 10% match rate on both revisions.
    const datasetSize = scenario === 'create-unique' ? 0 : scenario === 'non-indexed-search' ? 128 : scenario === 'sort-pagination' ? 1000 : count
    const scope = { ...scopeFor(datasetSize), array: scenario === 'non-indexed-search' ? 'search-scan' : 'records' }
    const organizationId = scope.organizationId
    const totalStart = performance.now()
    const result = { repo, scenario, trial, persistenceMode, operationCount: count, concurrency, datasetCount: datasetSize, fixtureHash: null }
    let db, runtime, releaseMaterialization = () => {}, restoreFilesystemHooks = () => {}
    try {
        const setupStart = performance.now()
        ;({ db, runtime } = await loadDatabase(repo, directory, organizationId, persistenceMode))
        result.fixtureHash = await seed(db, scope, datasetSize, organizationId)
        const prepopulationIndexStart = performance.now()
        await waitForIndex(runtime)
        result.prepopulationIndexDrainMs = performance.now() - prepopulationIndexStart
        if (scenario.startsWith('read-') || ['equality', 'nested-equality', 'numeric-range', 'non-indexed-search', 'and', 'or', 'sort-pagination'].includes(scenario)) {
            await closeForBenchmark(db)
            ;({ db, runtime } = await loadDatabase(repo, directory, organizationId, persistenceMode))
        } else if (runtime.persistenceTrace && ['update-uuid', 'delete-uuid'].includes(scenario)) {
            // Let Sprout writes finish while keeping the fixture resident in this DB instance.
            await waitForMaterialized(directory, io.originals)
        }
        result.setupMs = performance.now() - setupStart

        let coldRead
        if (!['create-unique', 'update-uuid', 'delete-uuid'].includes(scenario)) {
            const coldRequest = makeReadRequest(scenario, scope, datasetSize, 0)
            const beforeColdReadIo = ioStart()
            const coldStart = performance.now()
            const coldResponse = await db.execute(coldRequest)
            coldRead = performance.now() - coldStart
            validateRead(scenario, coldResponse, datasetSize, 0)
            result.coldFirstReadMs = coldRead
            result.coldFirstReadFilesystemOperations = diffCounts(io.counts, beforeColdReadIo)
        }

        const materializationTrace = { firstAt: undefined, lastAt: undefined, releaseAt: undefined, writes: 0 }
        let materializationBlockedResolve
        const materializationBlocked = new Promise(resolve => { materializationBlockedResolve = resolve })
        const materializationGate = new Promise(resolve => { releaseMaterialization = resolve })
        const originalWriteFile = fs.writeFile
        const originalUnlink = fs.unlink
        const isMaterializationPath = path => {
            const filename = String(path)
            return filename.startsWith(`${directory}/`) && !filename.endsWith('.log') && !filename.endsWith('.process.log')
        }
        if (runtime.persistenceTrace) runtime.persistenceTrace.enabled = true
        if (persistenceMode === 'append-only') {
            for (const [method, original] of [['writeFile', originalWriteFile], ['unlink', originalUnlink]]) {
                fs[method] = async (path, ...args) => {
                    const materialization = isMaterializationPath(path)
                    if (materialization) {
                        materializationTrace.firstAt ??= performance.now()
                        materializationTrace.writes++
                        materializationBlockedResolve()
                        await materializationGate
                    }
                    const value = await original(path, ...args)
                    if (materialization) materializationTrace.lastAt = performance.now()
                    return value
                }
            }
            syncBuiltinESMExports()
        } else if (persistenceMode === 'full') {
            for (const [method, original] of [['writeFile', originalWriteFile], ['unlink', originalUnlink]]) {
                fs[method] = async (path, ...args) => {
                    const materialization = isMaterializationPath(path)
                    if (materialization) { materializationTrace.firstAt ??= performance.now(); materializationTrace.writes++ }
                    const value = await original(path, ...args)
                    if (materialization) materializationTrace.lastAt = performance.now()
                    return value
                }
            }
            syncBuiltinESMExports()
        }
        restoreFilesystemHooks = () => {
            fs.writeFile = originalWriteFile
            fs.unlink = originalUnlink
            syncBuiltinESMExports()
        }
        const beforeOperationIo = ioStart()
        const latencies = []
        const operationStart = performance.now()
        let next = 0
        const worker = async () => {
            while (true) {
                const sequence = next++
                if (sequence >= count) return
                let request
                if (scenario === 'create-unique') {
                    request = { ...scope, execute: 'object.create', object: makeRecord(count + sequence, count, organizationId) }
                } else if (scenario === 'update-uuid') {
                    request = { ...scope, execute: 'object.update', object: { uuid: benchmarkUuid(sequence), '$inc.revision': 1 } }
                } else if (scenario === 'delete-uuid') {
                    request = { ...scope, execute: 'object.delete', object: { uuid: benchmarkUuid(sequence) } }
                } else request = makeReadRequest(scenario, scope, datasetSize, sequence)

                const started = performance.now()
                const response = await db.execute(request)
                const elapsed = performance.now() - started
                responseCheck(response, scenario)
                if (scenario === 'create-unique' || scenario === 'update-uuid' || scenario === 'delete-uuid') {
                    assert.equal(response.object?.length, 1, `${scenario} response count`)
                } else {
                    responseCheck(response, scenario)
                    assert.equal(response.object?.length, expectedReadCount(scenario, datasetSize), `${scenario} returned row count`)
                    if (sequence === 0 || sequence % 10_000 === 0 || sequence === count - 1)
                        validateRead(scenario, response, datasetSize, sequence)
                }
                latencies[sequence] = elapsed
                if ((sequence + 1) % 10_000 === 0)
                    process.stdout.write(`BENCH_CHILD stage=requests completed=${sequence + 1} total=${count}\n`)
            }
        }
        await Promise.all(Array.from({ length: concurrency }, worker))
        result.responseElapsedMs = performance.now() - operationStart
        latencies.sort((a, b) => a - b)
        result.response = {
            throughputOpsSec: count / (result.responseElapsedMs / 1000),
            avgLatencyMs: latencies.reduce((sum, value) => sum + value, 0) / latencies.length,
            p50Ms: latencies[Math.ceil(latencies.length * .5) - 1],
            p95Ms: latencies[Math.ceil(latencies.length * .95) - 1],
            p99Ms: latencies[Math.ceil(latencies.length * .99) - 1]
        }
        result.operationFilesystemOperations = diffCounts(io.counts, beforeOperationIo)
        const afterResponseIo = ioStart()

        process.stdout.write('BENCH_CHILD stage=index-drain start\n')
        if (['create-unique', 'update-uuid', 'delete-uuid'].includes(scenario)) await waitForIndex(runtime)
        result.indexDrainMs = performance.now() - operationStart - result.responseElapsedMs
        if (runtime.persistenceTrace) {
            await runtime.persistenceTrace.waitForAppends()
            result.oplogAppendElapsedMs = runtime.persistenceTrace.firstSubmissionAt === undefined ? 0 :
                runtime.persistenceTrace.lastAppendAt - runtime.persistenceTrace.firstSubmissionAt
            result.oplogAppendCount = runtime.persistenceTrace.latencies.length
            result.oplogAppendRequestAvgMs = result.oplogAppendCount
                ? runtime.persistenceTrace.latencies.reduce((sum, value) => sum + value, 0) / result.oplogAppendCount : 0
        } else {
            result.oplogAppendElapsedMs = 0
            result.oplogAppendCount = 0
            result.oplogAppendRequestAvgMs = 0
        }
        result.indexAppendFilesystemOperations = diffCounts(io.counts, afterResponseIo)
        if (persistenceMode === 'append-only' && ['update-uuid', 'delete-uuid'].includes(scenario)) {
            if (materializationTrace.firstAt === undefined) await Promise.race([materializationBlocked, new Promise(resolve => setTimeout(resolve, 50))])
            result.materializationPaused = materializationTrace.firstAt !== undefined
        }
        process.stdout.write(`BENCH_CHILD stage=index-drain complete ms=${result.indexDrainMs.toFixed(1)}\n`)
        result.oplogsBeforeDrain = await fsSnapshot(directory, io.originals).then(value => value.logs)
        const beforeDrainIo = ioStart()
        const drainStarted = performance.now()
        process.stdout.write('BENCH_CHILD stage=persistence-drain start\n')
        if (persistenceMode === 'disabled' && ['update-uuid', 'delete-uuid'].includes(scenario)) {
            const uuid = benchmarkUuid(scenario === 'update-uuid' ? 0 : count - 1)
            const read = responseCheck(await db.execute({ ...scope, execute: 'object.read', object: { uuid } }), 'resident verification')
            assert.equal(read.object.length, scenario === 'delete-uuid' ? 0 : 1)
            if (scenario === 'update-uuid') assert.equal(read.object[0].revision, 1)
            result.persistedSampleVerification = 'passed (resident-state verification; persistence disabled)'
        }
        if (persistenceMode === 'append-only') {
            materializationTrace.releaseAt = performance.now()
            releaseMaterialization()
        }
        await closeForBenchmark(db)
        db = undefined
        result.persistenceDrainMs = performance.now() - drainStarted
        result.materializationElapsedMs = materializationTrace.firstAt === undefined ? 0 :
            Math.max(0, materializationTrace.lastAt - (materializationTrace.releaseAt ?? materializationTrace.firstAt))
        result.materializationOperations = materializationTrace.writes
        restoreFilesystemHooks()
        process.stdout.write(`BENCH_CHILD stage=persistence-drain complete ms=${result.persistenceDrainMs.toFixed(1)}\n`)
        result.totalCompletionMs = result.responseElapsedMs + result.indexDrainMs + result.persistenceDrainMs
        result.peakRssBytes = process.resourceUsage().maxRSS * (process.platform === 'darwin' ? 1 : 1024)
        result.drainFilesystemOperations = diffCounts(io.counts, beforeDrainIo)

        if (['create-unique', 'update-uuid', 'delete-uuid'].includes(scenario) && persistenceMode !== 'disabled') {
            ;({ db, runtime } = await loadDatabase(repo, directory, organizationId))
            const offsets = [0, 1, 7, 99, Math.floor(count / 4), Math.floor(count / 2), count - 1]
            for (const offset of offsets) {
                const uuid = scenario === 'create-unique' ? benchmarkUuid(count + offset) : benchmarkUuid(offset)
                const read = responseCheck(await db.execute({ ...scope, execute: 'object.read', object: { uuid } }), `persisted verify ${offset}`)
                if (scenario === 'delete-uuid') assert.equal(read.object.length, 0, 'deleted record remains absent after reopen')
                else {
                    assert.equal(read.object.length, 1, 'written record survives reopen')
                    if (scenario === 'update-uuid') assert.equal(read.object[0].revision, 1, 'updated revision survives reopen')
                    else assert.equal(read.object[0].rank, count + offset, 'created rank survives reopen')
                }
            }
            result.persistedSampleVerification = 'passed (7 UUIDs after database reopen)'
            await closeForBenchmark(db)
            db = undefined
        } else if (!result.persistedSampleVerification) result.persistedSampleVerification = 'passed (cold read verified persisted dataset)'

        result.finalFilesystem = await fsSnapshot(directory, io.originals)
        result.finalOplogBytes = result.finalFilesystem.logs.reduce((sum, entry) => sum + entry.bytes, 0)
        result.filesystemOperationCounts = { total: { ...io.counts } }
        result.memoryAtEnd = process.memoryUsage()
        result.fullTrialCompletionMs = performance.now() - totalStart
        result.status = 'passed'
        process.stdout.write(`${JSON.stringify(result)}\n`)
    } catch (error) {
        result.status = 'failed'
        result.error = { name: error.name, message: error.message, stack: error.stack }
        process.stdout.write(`${JSON.stringify(result)}\n`)
        process.exitCode = 1
    } finally {
        releaseMaterialization()
        restoreFilesystemHooks()
        await closeForBenchmark(db).catch(() => {})
        await fs.rm(directory, { recursive: true, force: true })
    }
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b)
    const middle = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

async function launch(repo, scenario, trial) {
    const child = spawn(process.execPath, [script, '--child', repo, scenario, String(trial)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', pending = ''
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
        pending += chunk
        const lines = pending.split('\n')
        pending = lines.pop()
        for (const line of lines) {
            if (line.startsWith('{')) stdout += `${line}\n`
            else process.stdout.write(`${line}\n`)
        }
    })
    child.stderr.on('data', chunk => { stderr += chunk; process.stderr.write(chunk) })
    const [code] = await once(child, 'close')
    if (pending.startsWith('{')) stdout += pending
    else if (pending) process.stdout.write(`${pending}\n`)
    const resultLine = stdout.trim().split('\n').filter(line => line.startsWith('{')).at(-1)
    const result = resultLine ? JSON.parse(resultLine) : undefined
    if (code !== 0 || result?.status !== 'passed') throw new Error(`Benchmark failed ${scenario} trial ${trial} repo=${repo}: ${result?.error?.message ?? stderr}`)
    return result
}

function summarizeRuns(runs) {
    const response = Object.fromEntries(['throughputOpsSec', 'avgLatencyMs', 'p50Ms', 'p95Ms', 'p99Ms']
        .map(key => [key, median(runs.map(run => run.response[key]))]))
    const countsFor = field => {
        const ioKeys = [...new Set(runs.flatMap(run => Object.keys(run[field] ?? {})))].sort()
        return Object.fromEntries(ioKeys.map(key => [key, median(runs.map(run => run[field]?.[key] ?? 0))]))
    }
    const ioKeys = [...new Set(runs.flatMap(run => Object.keys(run.filesystemOperationCounts.total)))].sort()
    const ioMedian = Object.fromEntries(ioKeys.map(key => [key, median(runs.map(run => run.filesystemOperationCounts.total[key] ?? 0))]))
    const oplogSizes = runs[0].finalFilesystem.logs.reduce((summary, entry) => {
        const name = entry.path.split('/').at(-1)
        summary[name] ??= { files: 0, bytes: 0 }
        summary[name].files++
        summary[name].bytes += entry.bytes
        return summary
    }, {})
    return {
        response,
        fixtureHash: runs[0].fixtureHash,
        datasetCount: runs[0].datasetCount,
        coldFirstReadMs: runs[0].coldFirstReadMs === undefined ? undefined : median(runs.map(run => run.coldFirstReadMs)),
        coldFirstReadFilesystemOperations: runs.map(run => run.coldFirstReadFilesystemOperations),
        peakRssBytes: median(runs.map(run => run.peakRssBytes)),
        indexDrainMs: median(runs.map(run => run.indexDrainMs)),
        persistenceDrainMs: median(runs.map(run => run.persistenceDrainMs)),
        totalCompletionMs: median(runs.map(run => run.totalCompletionMs)),
        fullTrialCompletionMs: median(runs.map(run => run.fullTrialCompletionMs)),
        filesystemOperationCounts: { operation: countsFor('operationFilesystemOperations'), drain: countsFor('drainFilesystemOperations'), total: ioMedian },
        finalOplogBytes: median(runs.map(run => run.finalOplogBytes)),
        finalOplogFileCount: median(runs.map(run => run.finalFilesystem.logs.length)),
        finalOplogSizes: oplogSizes,
        persistedSampleVerification: runs.every(run => run.persistedSampleVerification.startsWith('passed'))
    }
}

async function runMixed(repo, trial) {
    const child = spawn(process.execPath, [join(currentRepo, 'test/benchmarks/persistence-refactor.mjs')], {
        cwd: currentRepo, env: { ...process.env, COCREATE_DB_BENCH_ROOT: repo, COCREATE_DB_BENCH_SIZES: String(count) },
        stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const [code] = await once(child, 'close')
    if (code !== 0) throw new Error(`Mixed CRUD benchmark failed trial ${trial} repo=${repo}: ${stderr}`)
    const rows = stdout.trim().split('\n').filter(line => line.startsWith('{')).map(JSON.parse)
    return rows.at(-1)
}

async function orchestrate() {
    const implementations = [{ name: 'baseline', repo: baselineRepo }, { name: 'current', repo: currentRepo }]
    await fs.mkdir(resultDirectory, { recursive: true })
    const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
    const outputFile = join(resultDirectory, `detailed-${count}-${timestamp}.json`)
    const progressFile = outputFile.replace(/\.json$/, '.progress.json')
    const swapLines = (await fs.readFile('/proc/swaps', 'utf8')).trim().split('\n')
    const report = {
        benchmark: 'detailed-matched-crud', operationCount: count, trialCount, concurrency,
        baselineRevision: baselineRepo, currentRevision: currentRepo,
        dataset: 'test/fixtures/lifecycle.mjs createBenchmarkRecord v3; same document schema and normal DB-built indexes; per-scenario dataset counts are reported',
        swap: { enabled: swapLines.length > 1, entries: swapLines.slice(1) },
        responseLatencyMeaning: 'time from db.execute call until response; excludes index and persistence drain',
        coldReadMeaning: 'single first read after closing and reopening the database on the persisted fixture',
        workloadSpecifications,
        scenarios: {}, mixedCrud: {}, rawTrials: {}
    }
    for (const scenario of selectedScenarios) {
        const grouped = {}
        for (const implementation of implementations) {
            const runs = []
            for (let trial = 1; trial <= trialCount; trial++) {
                process.stdout.write(`BENCH_START implementation=${implementation.name} scenario=${scenario} trial=${trial}/${trialCount} requests=${count} concurrency=${concurrency}\n`)
                runs.push(await launch(implementation.repo, scenario, trial))
                report.rawTrials[scenario] ??= {}
                report.rawTrials[scenario][implementation.name] = runs
                await fs.writeFile(progressFile, `${JSON.stringify(report, null, 2)}\n`)
            }
            grouped[implementation.name] = summarizeRuns(runs)
        }
        if (grouped.baseline.fixtureHash !== grouped.current.fixtureHash || grouped.baseline.datasetCount !== grouped.current.datasetCount)
            throw new Error(`Fixture mismatch for ${scenario}: baseline/current hashes or dataset counts differ`)
        report.scenarios[scenario] = grouped
    }
    for (const implementation of implementations) {
        const runs = []
        for (let trial = 1; trial <= trialCount; trial++) {
            process.stdout.write(`BENCH_START implementation=${implementation.name} scenario=mixed-crud trial=${trial}/${trialCount} requests=${count} concurrency=${concurrency}\n`)
            runs.push(await runMixed(implementation.repo, trial))
            report.rawTrials.mixedCrud ??= {}
            report.rawTrials.mixedCrud[implementation.name] = runs
            await fs.writeFile(progressFile, `${JSON.stringify(report, null, 2)}\n`)
        }
        report.mixedCrud[implementation.name] = {
            throughputOpsSec: median(runs.map(run => run.throughputOpsSec)),
            avgLatencyMs: median(runs.map(run => run.avgLatencyMs)),
            p50Ms: median(runs.map(run => run.p50Ms)), p95Ms: median(runs.map(run => run.p95Ms)), p99Ms: median(runs.map(run => run.p99Ms)),
            persistenceDrainMs: median(runs.map(run => run.persistenceDrainMs)),
            totalCompletionMs: median(runs.map(run => run.totalCompletionMs)),
            peakRssBytes: median(runs.map(run => run.peakRssBytes)),
            filesystemOperationCounts: runs.map(run => run.filesystemOperations),
            finalOplogBytes: median(runs.map(run => run.logBytes)), trials: runs
        }
    }
    const metric = (scenario, implementation, key) => report.scenarios[scenario][implementation].response[key]
    const change = scenario => (metric(scenario, 'current', 'throughputOpsSec') / metric(scenario, 'baseline', 'throughputOpsSec') - 1) * 100
    const fmt = value => Number(value).toFixed(3)
    const rows = selectedScenarios.map(scenario => `| ${scenario} | ${fmt(metric(scenario, 'baseline', 'throughputOpsSec'))} | ${fmt(metric(scenario, 'current', 'throughputOpsSec'))} | ${fmt(change(scenario))}% | ${fmt(metric(scenario, 'baseline', 'avgLatencyMs'))} | ${fmt(metric(scenario, 'current', 'avgLatencyMs'))} | ${fmt(metric(scenario, 'baseline', 'p50Ms'))} | ${fmt(metric(scenario, 'current', 'p50Ms'))} | ${fmt(metric(scenario, 'baseline', 'p95Ms'))} | ${fmt(metric(scenario, 'current', 'p95Ms'))} | ${fmt(metric(scenario, 'baseline', 'p99Ms'))} | ${fmt(metric(scenario, 'current', 'p99Ms'))} |`).join('\n')
    const secondary = selectedScenarios.map(scenario => {
        const base = report.scenarios[scenario].baseline, current = report.scenarios[scenario].current
        return `| ${scenario} | ${base.datasetCount} | ${fmt(base.peakRssBytes / 2 ** 20)} | ${fmt(current.peakRssBytes / 2 ** 20)} | ${fmt(base.coldFirstReadMs ?? 0)} | ${fmt(current.coldFirstReadMs ?? 0)} | ${fmt(base.indexDrainMs)} | ${fmt(current.indexDrainMs)} | ${fmt(base.persistenceDrainMs)} | ${fmt(current.persistenceDrainMs)} | ${fmt(base.totalCompletionMs)} | ${fmt(current.totalCompletionMs)} | ${base.finalOplogFileCount}/${base.finalOplogBytes} | ${current.finalOplogFileCount}/${current.finalOplogBytes} |`
    }).join('\n')
    const workloads = selectedScenarios.map(scenario => `| ${scenario} | ${report.scenarios[scenario].baseline.datasetCount} | ${workloadSpecifications[scenario]} |`).join('\n')
    const io = selectedScenarios.map(scenario => `### ${scenario}\n\n- Baseline total filesystem calls: \`${JSON.stringify(report.scenarios[scenario].baseline.filesystemOperationCounts)}\`\n- Current total filesystem calls: \`${JSON.stringify(report.scenarios[scenario].current.filesystemOperationCounts)}\``).join('\n\n')
    const mixed = report.mixedCrud
    const markdown = `# Detailed ${count.toLocaleString()} CRUD comparison\n\nBaseline: \`${baselineRepo}\`; current: \`${currentRepo}\`. Each scenario ran ${count.toLocaleString()} operations per trial at concurrency ${concurrency}, for ${trialCount} trials. Rows report the median of trial-level metrics. The fixture uses identical lifecycle records, including the same search payload suffix; data needed for updates, deletes and reads is prepopulated before timing, while unique creates start empty.\n\nRequest latency is measured from \`db.execute\` invocation until response. Index queue drain and persistence shutdown drain are excluded from those samples. Cold-read time is a separate single first read after DB close/reopen. The request workload then measures ${count.toLocaleString()} repeated requests on resident data. Peak RSS includes fixture setup and the timed workload in an isolated process. Scenario completion is request workload + index drain + persistence shutdown drain; full-trial time including prepopulation and verification is in the raw JSON.\n\n## Matched workload definitions\n\n| Operation | Dataset records | Selectivity, limit and returned count |\n|---|---:|---|\n${workloads}\n\n## Individual operation measurements\n\n| Operation | Baseline ops/sec | Current ops/sec | Change % | Baseline avg (ms) | Current avg (ms) | Baseline p50 (ms) | Current p50 (ms) | Baseline p95 (ms) | Current p95 (ms) | Baseline p99 (ms) | Current p99 (ms) |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n${rows}\n\n## Memory, cold read and persistence completion\n\nPeak RSS is MiB. Drain and total completion are milliseconds. Final oplog column is file count / aggregate bytes after close.\n\n| Operation | Dataset | Base peak RSS MiB | Current peak RSS MiB | Base cold first read ms | Current cold first read ms | Base index drain ms | Current index drain ms | Base persistence drain ms | Current persistence drain ms | Base total ms | Current total ms | Base final oplog | Current final oplog |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n${secondary}\n\n## Existing mixed CRUD comparison\n\nThe existing mixed workload is retained unchanged (20% unique creates, 40% updates, 20% UUID reads, 20% deletes). Each run counts ${count.toLocaleString()} requests at concurrency 4; the table shows medians across ${trialCount} trials.\n\n| Implementation | Ops/sec | Avg ms | p50 ms | p95 ms | p99 ms | Drain ms | Total ms | Peak RSS MiB | Final oplog bytes |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n| Baseline | ${fmt(mixed.baseline.throughputOpsSec)} | ${fmt(mixed.baseline.avgLatencyMs)} | ${fmt(mixed.baseline.p50Ms)} | ${fmt(mixed.baseline.p95Ms)} | ${fmt(mixed.baseline.p99Ms)} | ${fmt(mixed.baseline.persistenceDrainMs)} | ${fmt(mixed.baseline.totalCompletionMs)} | ${fmt(mixed.baseline.peakRssBytes / 2 ** 20)} | ${mixed.baseline.finalOplogBytes} |\n| Current | ${fmt(mixed.current.throughputOpsSec)} | ${fmt(mixed.current.avgLatencyMs)} | ${fmt(mixed.current.p50Ms)} | ${fmt(mixed.current.p95Ms)} | ${fmt(mixed.current.p99Ms)} | ${fmt(mixed.current.persistenceDrainMs)} | ${fmt(mixed.current.totalCompletionMs)} | ${fmt(mixed.current.peakRssBytes / 2 ** 20)} | ${mixed.current.finalOplogBytes} |\n\n## Filesystem operation counts\n\n${io}\n\nCorrectness verification after persistence close/reopen: ${selectedScenarios.map(scenario => `${scenario}=${report.scenarios[scenario].current.persistedSampleVerification && report.scenarios[scenario].baseline.persistedSampleVerification ? 'passed' : 'failed'}`).join(', ')}.\n\nRaw trial data: [JSON](${outputFile.split('/').at(-1)}).\n`
    await fs.writeFile(outputFile, `${JSON.stringify(report, null, 2)}\n`)
    await fs.writeFile(outputFile.replace(/\.json$/, '.md'), markdown)
    process.stdout.write(`BENCH_REPORT ${outputFile.replace(/\.json$/, '.md')}\n`)
    process.stdout.write(`BENCH_REPORT ${outputFile}\n`)
}

if (process.argv[2] === '--child') {
    await runChild({ repo: resolve(process.argv[3]), scenario: process.argv[4], trial: Number(process.argv[5]), persistenceMode: process.argv[6] ?? 'full' })
} else {
    if (count < 101) throw new Error('Operation count must be at least 101 for multi-UUID query fixtures')
    await orchestrate()
}
