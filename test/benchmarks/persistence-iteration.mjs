import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtemp, rm, mkdir, writeFile, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { once } from 'node:events'

const script = fileURLToPath(import.meta.url)
const repo = resolve(dirname(script), '../..')
const baseline = resolve(process.env.COCREATE_DB_BENCH_BASELINE ?? '/tmp/db-before-persistence')
const count = Math.max(1, Number(process.env.COCREATE_DB_BENCH_OPERATIONS ?? 1000))
const concurrency = 4
const crud = ['create-unique', 'update-uuid', 'delete-uuid', 'read-uuid', 'read-multiple-uuid', 'equality', 'nested-equality']
const scenarios = (process.env.COCREATE_DB_BENCH_SCENARIOS ?? crud.join(',')).split(',').filter(Boolean)
if (scenarios.some(scenario => !crud.includes(scenario))) throw new Error(`Unknown CRUD scenario: ${scenarios.find(scenario => !crud.includes(scenario))}`)
const fixture = pathToFileURL(join(repo, 'test/fixtures/lifecycle.mjs')).href
async function closeForBenchmark(db) {
    if (typeof db?.trees?.close === 'function') {
        await db.trees.close()
        if (db.persistence?.idle) await db.persistence.idle()
        else await db.persistence?.close?.()
    } else await db?.close?.()
}

if (process.argv[2] === '--crud-child') {
    const targetRepo = resolve(process.argv[3]), scenario = process.argv[4]
    const { benchmarkUuid, createBenchmarkRecord, lifecycleRoot } = await import(fixture)
    const [{ default: DB }, { databaseRuntimes }] = await Promise.all([
        import(pathToFileURL(join(targetRepo, 'src/server/index.js'))),
        import(pathToFileURL(join(targetRepo, 'src/server/context.js')))
    ])
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-iteration-crud-'))
    const scope = { ...lifecycleRoot(count), storage: 'bench', database: 'app', array: 'records' }
    let db = await DB.init({}, { prompt: false, config: { persistence: { path: directory }, root: { length: 64 } } })
    const latencies = [], ids = Array.from({ length: 100 }, (_, i) => benchmarkUuid(i))
    const request = (execute, object) => db.execute({ ...scope, execute, object })
    const valid = response => { assert.equal(response?.success, true, response?.error?.join('; ')); return response }
    try {
        const records = Array.from({ length: count }, (_, i) => createBenchmarkRecord(i, count, scope.organizationId))
        if (scenario !== 'create-unique') {
            for (let offset = 0; offset < records.length; offset += 100)
                valid(await request('object.create', records.slice(offset, offset + 100)))
            const runtime = databaseRuntimes.get(db)
            while (runtime.pendingIndexCount) await new Promise(resolve => setTimeout(resolve, 1))
            await closeForBenchmark(db)
            // Use a fresh instance to ensure the measured requests use fully initialized resident data.
            const reopened = await DB.init({}, { prompt: false, config: { persistence: { path: directory }, root: { length: 64 } } })
            db = reopened
        }
        const invoke = async i => {
            let response
            switch (scenario) {
                case 'create-unique': response = await request('object.create', createBenchmarkRecord(count + i, count, scope.organizationId)); break
                case 'update-uuid': response = await request('object.update', { uuid: benchmarkUuid(i), '$inc.revision': 1 }); break
                case 'delete-uuid': response = await request('object.delete', { uuid: benchmarkUuid(i) }); break
                case 'read-uuid': response = await request('object.read', { uuid: benchmarkUuid(i % count) }); break
                case 'read-multiple-uuid': response = await db.execute({ ...scope, execute:'object.read', object:ids.map(uuid=>({uuid})) }); break
                case 'equality': response = await db.execute({ ...scope, execute:'object.read', filter:{query:{group:'group-3'},limit:100} }); break
                case 'nested-equality': response = await db.execute({ ...scope, execute:'object.read', filter:{query:{'profile.team':'team-7'},limit:100} }); break
            }
            valid(response)
            const expected = scenario === 'read-uuid' ? 1 : scenario === 'read-multiple-uuid' ? ids.length :
                scenario === 'equality' ? Math.floor((count - 4) / 10) + 1 : scenario === 'nested-equality' ? Math.floor((count - 8) / 20) + 1 : 1
            if (scenario.startsWith('read-') || scenario.includes('equality')) assert.equal(response.object?.length, expected, `${scenario} result count`)
            return response
        }
        let next = 0
        const started = performance.now()
        await Promise.all(Array.from({ length: concurrency }, async () => {
            while (true) {
                const i = next++
                if (i >= count) return
                const begin = performance.now(); await invoke(i); latencies.push(performance.now() - begin)
            }
        }))
        const elapsed = performance.now() - started
        latencies.sort((a,b) => a-b)
        await closeForBenchmark(db)
        process.stdout.write(JSON.stringify({ mode: 'crud', scenario, requests: count, concurrency,
            throughputOpsSec: count / elapsed * 1000, avgLatencyMs: latencies.reduce((a,b)=>a+b,0)/count,
            p50Ms: latencies[Math.ceil(count*.5)-1], p95Ms: latencies[Math.ceil(count*.95)-1],
            p99Ms: latencies[Math.ceil(count*.99)-1], peakRssBytes: process.resourceUsage().maxRSS * 1024 }) + '\n')
    } finally { await closeForBenchmark(db).catch(()=>{}); await rm(directory,{recursive:true,force:true}) }
} else if (process.argv[2] === '--persistence-child') {
    const targetRepo = resolve(process.argv[3]), mode = process.argv[4]
    const operations = ['open','mkdir','writeFile','rename','unlink','truncate','stat','readdir','readFile']
    const counts = Object.create(null), roots = new Set()
    for (const name of operations) {
        const original = fs[name]
        fs[name] = async (...args) => {
            const paths = args.slice(0, name === 'rename' ? 2 : 1).map(String)
            if (paths.some(path => [...roots].some(root => path.startsWith(root)))) counts[name] = (counts[name] ?? 0) + 1
            const result = await original(...args)
            if (name === 'open') for (const operation of ['read','write','truncate']) {
                const method = result[operation].bind(result)
                result[operation] = async (...values) => {
                    if ([...roots].some(root => String(args[0]).startsWith(root))) {
                        const key = `handle.${operation}`
                        counts[key] = (counts[key] ?? 0) + 1
                    }
                    return method(...values)
                }
            }
            return result
        }
    }
    syncBuiltinESMExports()
    let persistenceModule
    try { persistenceModule = await import(pathToFileURL(join(targetRepo,'src/server/persistence.js'))) }
    catch {
        try { persistenceModule = await import(pathToFileURL(join(targetRepo,'src/server/persistence/index.js'))) }
        catch { persistenceModule = await import(pathToFileURL(join(targetRepo,'src/server/persistence/server.js'))) }
    }
    const init = persistenceModule.init
    const directory = await mkdtemp(join(tmpdir(),'cocreate-oplog-iteration-')); roots.add(directory)
    const scope = { organizationId:'bench-org', seed:'bench-seed', kind:'leaf' }
    const request = i => ({ ...scope, operation:'write', uuid:`leaf-${i}`, data:JSON.stringify({i,value:'x'.repeat(48)}) })
    const latencies=[]
    let releaseMaterialization, materializationBlockedResolve
    const materializationBlocked = new Promise(resolve => { materializationBlockedResolve = resolve })
    const materializationGate = mode === 'append-only' ? new Promise(resolve => { releaseMaterialization = resolve }) : Promise.resolve()
    if (mode === 'append-only') {
        const originalWriteFile = fs.writeFile
        fs.writeFile = async (path,...args) => {
            if (!String(path).endsWith('.log') && !String(path).endsWith('.process.log')) {
                materializationBlockedResolve()
                await materializationGate
            }
            return originalWriteFile(path,...args)
        }
        syncBuiltinESMExports()
    }
    try {
        let persistence, started, records=count, submissionsMs
        if (mode === 'materialize-only') {
            const logDir=join(directory,scope.organizationId,scope.seed,'log')
            await mkdir(logDir,{recursive:true})
            const chunks=[]
            for(let i=0;i<count;i++) {
                const req=request(i), data=Buffer.from(req.data); delete req.data
                const meta=Buffer.from(JSON.stringify(req)), header=Buffer.alloc(9)
                header.writeUInt32LE(meta.length,1); header.writeUInt32LE(data.length,5)
                chunks.push(header,meta,data)
            }
            await writeFile(join(logDir,'0.log'),Buffer.concat(chunks))
            started=performance.now(); persistence=await init({directory,onError:error=>{throw error}})
        } else {
            persistence=await init({directory,onError:error=>{throw error}})
            started=performance.now(); let next=0
            if(mode==='append-only') {
                const first=persistence.execute(request(next++));
                await materializationBlocked
                const t=performance.now(); await first; latencies.push(performance.now()-t)
            }
            await Promise.all(Array.from({length:concurrency},async()=>{while(true){const i=next++;if(i>=count)return
                const t=performance.now();await persistence.execute(request(i));latencies.push(performance.now()-t)}}))
        }
        submissionsMs=mode==='materialize-only'?undefined:performance.now()-started
        const pending=await snapshotLogs(directory)
        if(releaseMaterialization) releaseMaterialization()
        const drainStart=performance.now(); await (persistence.idle ? persistence.idle() : persistence.close()); const drainMs=performance.now()-drainStart
        const elapsed=mode==='materialize-only'?performance.now()-started:(submissionsMs??0)+drainMs
        const result={mode,recordsSubmitted:mode==='materialize-only'?0:count,recordsMaterialized:records,
            appendRecordsPerSec:mode==='materialize-only'?undefined:count/(submissionsMs/1000),
            submissionToAppendMs:mode==='materialize-only'?undefined:percentiles(latencies),
            materializedRecordsPerSec:records/(elapsed/1000),submissionElapsedMs:submissionsMs,
            persistenceCompletionMs:elapsed,persistenceDrainMs:drainMs,
            pendingAppendCount:pending.incomingRecords,pendingAppendBytes:pending.incomingBytes,
            pendingMaterializationCount:pending.processingRecords,pendingMaterializationBytes:pending.processingBytes,
            peakRssBytes:process.resourceUsage().maxRSS*1024,filesystemOperations:counts}
        process.stdout.write(JSON.stringify(result)+'\n')
    } finally { await rm(directory,{recursive:true,force:true}) }
} else {
    const directory=resolve(process.env.COCREATE_DB_ITERATION_OUTPUT ?? join(repo,'test/benchmarks/providers/cocreatedb/results/persistence-iteration'))
    await fs.mkdir(directory,{recursive:true})
    const implementations=[['baseline',baseline],['current',repo]], report={requestsPerScenario:count,concurrency,trialCount:Number(process.env.COCREATE_DB_BENCH_TRIALS??1),swap:(await fs.readFile('/proc/swaps','utf8')).trim(),crud:{},persistence:{}}
    const persistenceOnly=process.env.COCREATE_DB_ITERATION_PERSISTENCE_ONLY==='1'
    const crudOnly=process.env.COCREATE_DB_ITERATION_CRUD_ONLY==='1'
    if(report.swap.split('\n').length>1) throw new Error('Swap is enabled; refusing to benchmark')
    const output=join(directory,`iteration-${Date.now()}.json`)
    const checkpoint = async () => fs.writeFile(output,JSON.stringify(report,null,2)+'\n')
    await checkpoint()
    for(const [name,target] of implementations) {
        report.crud[name]={}
        for(const scenario of persistenceOnly?[]:scenarios) {
            const trials=[]
            for(let trial=1;trial<=report.trialCount;trial++) {
                process.stdout.write(`ITERATION_START type=crud implementation=${name} scenario=${scenario} trial=${trial}/${report.trialCount}\n`)
                trials.push(await runCrud(target,scenario,trial))
                await checkpoint()
            }
            report.crud[name][scenario]=trials
            await checkpoint()
        }
        report.persistence[name]={}
        const hasStandalonePersistence = await Promise.any([
            fs.access(join(target,'src/server/persistence.js')),
            fs.access(join(target,'src/server/persistence/index.js'))
        ]).then(()=>true,()=>false)
        if (crudOnly) report.persistence[name]={status:'not-run',reason:'CRUD-only comparison'}
        else if (hasStandalonePersistence) {
            for(const mode of ['append-only','materialize-only','concurrent']) {
                report.persistence[name][mode]=[]
                for(let trial=1;trial<=report.trialCount;trial++) {
                    process.stdout.write(`ITERATION_START type=persistence implementation=${name} mode=${mode} trial=${trial}/${report.trialCount}\n`)
                    report.persistence[name][mode].push(await child('--persistence-child',target,mode))
                    await checkpoint()
                }
            }
        } else report.persistence[name]={status:'not-comparable',reason:'Baseline uses the pre-refactor persistence/server.js adapter and oplog format; current direct oplog workload does not map to it.'}
        await checkpoint()
    }
    await fs.writeFile(output,JSON.stringify(report,null,2)+'\n')
    const metric=(impl,scenario,key)=>median(report.crud[impl][scenario].map(run=>key==='response.'?
        run.response.throughputOpsSec:run.response[key]))
    const rows=persistenceOnly?'CRUD scenarios omitted for the persistence-only validation.':scenarios.map(scenario=>{
        const b=metric('baseline',scenario,'throughputOpsSec'),c=metric('current',scenario,'throughputOpsSec')
        const bRun=report.crud.baseline[scenario],cRun=report.crud.current[scenario]
        const value=(runs,key)=>median(runs.map(run=>run.response[key]))
        return `| ${scenario} | ${b.toFixed(1)} | ${c.toFixed(1)} | ${((c/b-1)*100).toFixed(1)}% | ${value(bRun,'avgLatencyMs').toFixed(3)} | ${value(cRun,'avgLatencyMs').toFixed(3)} | ${value(bRun,'p50Ms').toFixed(3)} | ${value(cRun,'p50Ms').toFixed(3)} | ${value(bRun,'p95Ms').toFixed(3)} | ${value(cRun,'p95Ms').toFixed(3)} | ${value(bRun,'p99Ms').toFixed(3)} | ${value(cRun,'p99Ms').toFixed(3)} |`
    }).join('\n')
    const persistenceSummary=Object.entries(report.persistence.current).flatMap(([mode,runs]) =>
        Array.isArray(runs) ? runs.map((run,index) =>
            `| ${mode} | ${index+1} | ${run.recordsSubmitted} | ${run.recordsMaterialized} | ${run.appendRecordsPerSec?.toFixed(1)??'—'} | ${run.submissionToAppendMs?.avgMs.toFixed(3)??'—'} | ${run.submissionToAppendMs?.p95Ms.toFixed(3)??'—'} | ${run.materializedRecordsPerSec.toFixed(1)} | ${run.pendingAppendCount} / ${run.pendingAppendBytes} | ${run.pendingMaterializationCount} / ${run.pendingMaterializationBytes} | ${(run.peakRssBytes/2**20).toFixed(1)} | ${JSON.stringify(run.filesystemOperations)} | ${run.persistenceCompletionMs.toFixed(1)} / ${run.persistenceDrainMs.toFixed(1)} |`)
            : []).join('\n')
    const crudVerification=persistenceOnly?'CRUD verification omitted in this persistence-only run.':scenarios.map(s=>`${s}=${report.crud.current[s].every(x=>String(x.persistedSampleVerification).startsWith('passed'))?'passed':'failed'}`).join(', ')
    const markdown=`# Persistence rapid iteration benchmark\n\nRequests per CRUD scenario: ${count}; concurrency: 4; trials: ${report.trialCount}. Swap was verified disabled before starting. CRUD latency is measured at the DB response boundary; persistence completion is reported separately. CRUD fixtures and document structures come from the existing lifecycle benchmark.\n\n## CRUD comparison\n\n| Scenario | Baseline ops/sec | Current ops/sec | Change | Base avg ms | Current avg ms | Base p50 | Current p50 | Base p95 | Current p95 | Base p99 | Current p99 |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n${rows}\n\nCRUD correctness: ${crudVerification}.\n\n## Isolated current persistence workloads\n\nA persistence record is one directly submitted leaf resource. Append-only pauses materialization at the first destination write while recording append acknowledgements; concurrent allows append and materialization to proceed together. Materialization-only starts from a prebuilt incoming log. Filesystem counts include fs.promises and reused FileHandle read, write, and truncate calls within the temporary persistence directory.\n\n| Mode | Trial | Submitted records | Materialized records | Append records/sec | Submission avg ms | Submission p95 ms | Materialized records/sec | Incoming records / bytes | Processing records / bytes | Peak RSS MiB | Filesystem calls | Completion / drain ms |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|\n${persistenceSummary}\n\nThe preserved pre-refactor baseline uses a different persistence adapter and oplog format, so record-level persistence modes are marked not comparable in the JSON.\n`
    await fs.writeFile(output.replace(/\.json$/,'.md'),markdown)
    process.stdout.write(`PERSISTENCE_ITERATION_REPORT ${output}\n`)
}

async function child(kind,target,mode){
    const proc=spawn(process.execPath,[script,kind,target,mode],{stdio:['ignore','pipe','inherit']})
    let data='';proc.stdout.setEncoding('utf8');proc.stdout.on('data',chunk=>{data+=chunk})
    const [code]=await once(proc,'close');if(code!==0)throw new Error(`${kind} ${mode} failed for ${target}`)
    return JSON.parse(data.trim().split('\n').at(-1))
}
async function runCrud(target,scenario,trial){
    const runner=join(repo,'test/benchmarks/detailed-persistence-crud.mjs')
    const proc=spawn(process.execPath,[runner,'--child',target,scenario,String(trial)],{
        env:{...process.env,COCREATE_DB_BENCH_OPERATIONS:String(count)},stdio:['ignore','pipe','inherit']})
    let output='';proc.stdout.setEncoding('utf8');proc.stdout.on('data',chunk=>{output+=chunk})
    const [code]=await once(proc,'close');const result=output.trim().split('\n').map(line=>{try{return JSON.parse(line)}catch{return undefined}}).filter(Boolean).at(-1)
    if(code!==0||result?.status!=='passed')throw new Error(`CRUD scenario ${scenario} trial ${trial} failed for ${target}`)
    return result
}
async function snapshotLogs(root){const result={incomingBytes:0,incomingRecords:0,processingBytes:0,processingRecords:0};async function walk(dir){for(const ent of await readdir(dir,{withFileTypes:true}).catch(()=>[])){const path=join(dir,ent.name);if(ent.isDirectory())await walk(path);else if(ent.name.endsWith('.log')){const data=await fs.readFile(path),processing=ent.name.endsWith('.process.log'),bytes=processing?'processingBytes':'incomingBytes',records=processing?'processingRecords':'incomingRecords';result[bytes]+=data.length;let offset=0;while(offset+9<=data.length){const len=9+data.readUInt32LE(offset+1)+data.readUInt32LE(offset+5);if(offset+len>data.length)break;result[records]++;offset+=len}}}}await walk(root);return result}
function percentiles(values){values.sort((a,b)=>a-b);return{avgMs:values.reduce((a,b)=>a+b,0)/values.length,p50Ms:values[Math.ceil(values.length*.5)-1],p95Ms:values[Math.ceil(values.length*.95)-1],p99Ms:values[Math.ceil(values.length*.99)-1]}}
function median(values){const sorted=[...values].sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2}
