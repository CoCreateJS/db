// Run on a fresh checkout with: node test/benchmarks/diagnostics/cold-retrieval.mjs --run-dir=/tmp/cold-run
// The runner builds 10K records, drains and exits, then measures each query in a fresh process and warm in that process.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { init as initPersistence } from '../../../src/server/persistence/index.js'
import { createRuntime } from '../../../test-support/runtime.mjs'

const script = fileURLToPath(import.meta.url)
const args = new Map(process.argv.slice(2).filter(value => value.startsWith('--')).map(value => {
    const [key, ...rest] = value.slice(2).split('=')
    return [key, rest.join('=') || true]
}))
const count = Number(args.get('documents') ?? 10_000)
const runDir = resolve(String(args.get('run-dir') ?? `/tmp/cocreatedb-cold-retrieval-${Date.now()}-${process.pid}`))
const dataDir = resolve(String(args.get('data-dir') ?? `${runDir}/persistence`))
const organizationId = 'cold-retrieval-benchmark'
const scope = { organizationId, storage: 'bench', database: 'app', array: 'records' }
const seedConfig = { object: {} }
const queries = {
    exact: { query: { rank: Math.floor(count / 2) }, expected: 1 },
    narrow: { query: { rank: { $gte: Math.floor(count / 2) - 5, $lt: Math.floor(count / 2) + 5 } }, expected: 10 },
    miss: { query: { rank: count + 1 }, expected: 0 }
}

if (count !== 10_000) throw new Error('This benchmark is intentionally fixed to exactly 10,000 documents')

function record(rank) {
    return { uuid: rank.toString(16).padStart(32, '0'), rank,
        group: `group-${rank % 10}`, value: `value-${rank}`,
        payload: 'x'.repeat(32 + rank % 32) }
}

function hash(value) { return createHash('sha256').update(value).digest('hex') }
function byteLength(data) {
    if (data === undefined || data === null) return 0
    if (Buffer.isBuffer(data) || ArrayBuffer.isView(data)) return data.byteLength
    if (data instanceof ArrayBuffer) return data.byteLength
    return Buffer.byteLength(typeof data === 'string' ? data : JSON.stringify(data))
}

function createReadCounter() {
    const byKind = Object.create(null)
    return {
        byKind,
        clear() { for (const key of Object.keys(byKind)) delete byKind[key] },
        track(persistence) {
            return { ...persistence, async execute(request) {
                const data = await persistence.execute(request)
                if (request.operation === 'read') {
                    const row = byKind[request.kind ?? 'unknown'] ??= { reads: 0, bytes: 0 }
                    row.reads++
                    row.bytes += byteLength(data)
                }
                return data
            } }
        },
        summary() { return structuredClone(byKind) }
    }
}

async function openDb(counter) {
    const persistence = await initPersistence({ directory: dataDir, workerId: 0 })
    const tracked = counter.track(persistence)
    const db = await createRuntime(undefined, { persistence: tracked, seeds: seedConfig,
        config: { branch: { length: 64 }, root: { length: 64 } }, mode: 'adaptive' })
    return { db, runtime: db, persistence }
}

async function waitForIndex(runtime) {
    const started = performance.now()
    while (runtime.pendingIndexCount) {
        if (performance.now() - started > 120_000)
            throw new Error(`Index queue did not drain (${runtime.pendingIndexCount} pending)`)
        await new Promise(resolve => setTimeout(resolve, 10))
    }
}

function request(query) {
    return { ...scope, execute: 'object.read', filter: { query, limit: 0 }, awaitIndex: false }
}

async function build() {
    const counter = createReadCounter()
    const { db, runtime, persistence } = await openDb(counter)
    let closed = false
    try {
        const documents = Array.from({ length: count }, (_, rank) => record(rank))
        const fixtureHash = hash(JSON.stringify(documents))
        const response = await db.execute({ ...scope, execute: 'object.create', object: documents, awaitIndex: false })
        assert.equal(response.success, true, response.error?.join('; '))
        assert.equal(response.object.length, count)
        await waitForIndex(runtime)
        await db.trees.close()
        closed = true
        await persistence.idle()
        assert.equal(runtime.pendingIndexCount, 0)
        const result = { phase: 'build', documents: count, fixtureHash,
            pendingIndexAfterDrain: runtime.pendingIndexCount, persistenceDrained: true }
        await writeFile(`${runDir}/fixture.json`, JSON.stringify(result, null, 2))
        return result
    } finally {
        if (!closed) await db.trees.close().catch(() => {})
        await persistence.idle()
    }
}

async function queryCold(name) {
    const definition = queries[name]
    if (!definition) throw new Error(`Unknown query: ${name}`)
    const counter = createReadCounter()
    const { db, persistence } = await openDb(counter)
    try {
        const run = async () => {
            counter.clear()
            const started = performance.now()
            const response = await db.execute(request(definition.query))
            const latencyMs = performance.now() - started
            assert.equal(response.success, true, response.error?.join('; '))
            const uuids = response.object.map(leaf => leaf.uuid)
            assert.equal(uuids.length, definition.expected)
            return { latencyMs, readCountsByKind: counter.summary(), resultCount: uuids.length,
                resultHash: hash(JSON.stringify(uuids)) }
        }
        const cold = await run()
        const warm = await run()
        assert.equal(cold.resultHash, warm.resultHash, `${name} cold/warm result mismatch`)
        const result = { phase: 'query', query: name, cold, warm, parity: true,
            awaitIndex: false, processId: process.pid }
        await writeFile(`${runDir}/${name}.json`, JSON.stringify(result, null, 2))
        return result
    } finally {
        await db.trees.close().catch(() => {})
        await persistence.idle()
    }
}

function runChild(phase, query) {
    return new Promise((resolveRun, reject) => {
        const child = spawn(process.execPath, [script, `--worker=${phase}`, `--run-dir=${runDir}`,
            `--data-dir=${dataDir}`, ...(query ? [`--query=${query}`] : [])], { stdio: ['ignore', 'pipe', 'inherit'] })
        let output = ''
        child.stdout.setEncoding('utf8').on('data', data => { output += data })
        child.once('error', reject)
        child.once('exit', code => {
            const line = output.split('\n').findLast(value => value.startsWith('COLD_RESULT='))
            if (code || !line) return reject(new Error(`Cold retrieval worker failed (${phase}/${query ?? ''}, exit ${code}): ${output}`))
            try { resolveRun(JSON.parse(line.slice('COLD_RESULT='.length))) }
            catch (error) { reject(error) }
        })
    })
}

async function main() {
    await mkdir(runDir, { recursive: true })
    let existingFixture = true
    try { await access(`${runDir}/fixture.json`) }
    catch (error) { if (error.code === 'ENOENT') existingFixture = false; else throw error }
    if (existingFixture) throw new Error(`Run directory already contains a fixture; choose a fresh --run-dir: ${runDir}`)
    const fixture = await runChild('build')
    const results = {}
    for (const name of Object.keys(queries)) results[name] = await runChild('query', name)
    const report = { documents: count, fixtureHash: fixture.fixtureHash,
        commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: resolve(dirname(script), '../../..'), encoding: 'utf8' }).trim(),
        node: process.version, platform: `${process.platform}-${process.arch}`,
        persistenceDirectory: dataDir,
        retrievalTemperature: 'application-cold after a fresh process; OS filesystem cache is uncontrolled and not flushed',
        results }
    await writeFile(`${runDir}/report.json`, JSON.stringify(report, null, 2))
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
}

if (args.has('worker')) {
    await mkdir(runDir, { recursive: true })
    const result = args.get('worker') === 'build' ? await build() : await queryCold(String(args.get('query')))
    process.stdout.write(`COLD_RESULT=${JSON.stringify(result)}\n`)
} else await main()
