import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { IdempotentOperationLedger } from '../test-support/idempotent-operation-ledger.mjs'
import { classifyOperationStatus, classifyWorkerExit, makeRequestTimeoutError } from '../test-support/benchmark-outcomes.mjs'

test('a capacity-rejected batch retries under the same operation ID and acknowledges once', async () => {
    const ledger = new IdempotentOperationLedger(8)
    let attempts = 0, mutations = 0
    const run = () => ledger.execute('batch-1', async () => {
        attempts++
        if (attempts === 1) throw Object.assign(new Error('Memory capacity exceeded'), { code: 'DB_CAPACITY_EXCEEDED' })
        mutations++
        return { count: 10 }
    })
    await assert.rejects(run(), error => error.code === 'DB_CAPACITY_EXCEEDED')
    assert.equal(ledger.status('batch-1').state, 'capacity')
    assert.deepEqual(await run(), { count: 10 })
    assert.deepEqual(await run(), { count: 10 })
    assert.equal(attempts, 2)
    assert.equal(mutations, 1)
    assert.equal(ledger.status('batch-1').state, 'succeeded')
})

test('operation timeouts and worker termination have distinct machine-readable classifications', async () => {
    const timeout = makeRequestTimeoutError({ workerId: 2, requestType: 'createBatch', operationId: 'batch-2', timeoutMs: 25 })
    assert.equal(timeout.code, 'REQUEST_TIMEOUT')
    assert.equal(timeout.operationId, 'batch-2')
    assert.equal(classifyOperationStatus({ state: 'running' }), 'outcome-pending')
    assert.equal(classifyOperationStatus({ state: 'succeeded' }), 'verified-success')
    assert.equal(classifyOperationStatus({ state: 'unknown' }), 'verified-not-started')

    const child = spawn(process.execPath, ['-e', 'process.exit(23)'], { stdio: 'ignore' })
    const [code, signal] = await new Promise(resolve => child.once('exit', (exitCode, exitSignal) => resolve([exitCode, exitSignal])))
    assert.equal(code, 23)
    assert.equal(classifyWorkerExit({ code, signal }), 'process-crash')
    assert.equal(classifyWorkerExit({ code: null, signal: 'SIGTERM' }), 'terminated-by-signal')
    assert.equal(classifyWorkerExit({ code: 0, signal: null, expected: true }), 'expected-shutdown')
})
