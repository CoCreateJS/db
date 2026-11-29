// Sequential fresh-process factorial comparison. No production profiling hooks.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
const execute = promisify(execFile)
const option = (name, fallback) => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
const records = Number(option('total-records', 600000))
const workers = Number(option('workers', 2))
const crud = Number(option('crud-operations', 100))
const output = resolve(process.env.BENCH_OUTPUT_DIR ?? `test/benchmarks/providers/cocreatedb/results/create-identity-${records}-${Date.now()}`)
await mkdir(output, { recursive: true })
const cases = []
const resume = process.argv.includes('--resume')
// Measure no-I/O controls first, without prior real-disk dirty-page activity.
for (const persistence of ['disabled', 'noop', 'local']) for (const ids of ['supplied', 'generated']) {
    const name = `${ids}-${persistence}`, directory = resolve(output, name)
    if (resume) {
        let saved
        try { saved = JSON.parse(await readFile(resolve(directory, 'result.json'), 'utf8')) }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        if (saved?.status === 'passed' && saved.totalRecords === records && saved.workerCount === workers && saved.crudOperationsPerOrganization === crud) {
            cases.push({ name, result: saved })
            console.log(`RESUME ${name}`)
            continue
        }
    }
    console.log(`START ${name} ${new Date().toISOString()}`)
    await writeFile(resolve(output, 'progress.json'), JSON.stringify({ current: name, completed: cases.map(row => row.name) }, null, 2)+'\n')
    const { stdout, stderr } = await execute(process.execPath, ['test/benchmarks/diagnostics/worker-affinity.mjs',
        `--total-records=${records}`, `--workers=${workers}`, `--crud-operations=${crud}`, `--id-mode=${ids}`], {
        cwd: process.cwd(), timeout: 3600000, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, BENCH_PERSISTENCE: persistence, BENCH_OUTPUT_DIR: directory }
    })
    await writeFile(resolve(directory, 'runner.log'), stdout + stderr)
    const result = JSON.parse(await readFile(resolve(directory, 'result.json'), 'utf8'))
    if (result.status !== 'passed') throw Error(`Case ${name} did not pass`)
    cases.push({ name, result })
    await writeFile(resolve(output, 'matrix.json'), JSON.stringify(cases, null, 2)+'\n')
    console.log(`DONE ${name} ack=${result.bulkCreate.acknowledgementWallMs.toFixed(1)}ms indexReady=${result.createAndIndexMs.toFixed(1)}ms leafAccess=${result.uuidExistence.physicalAccessAtIndexReady}`)
}
await writeFile(resolve(output, 'progress.json'), JSON.stringify({ status: 'passed', completed: cases.map(row => row.name) }, null, 2)+'\n')
console.log(`RESULTS ${output}`)

await execute(process.execPath, ['test/benchmarks/diagnostics/create-identity-report.mjs', output], { cwd: process.cwd() })
