import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const execute = promisify(execFile)
test('periodic and phase checkpoints serialize report writes and generated-ID probes stay zero', { timeout: 30000 }, async () => {
    const output = await mkdtemp(join(tmpdir(), 'db-checkpoint-test-'))
    try {
        await execute(process.execPath, ['test/benchmarks/diagnostics/worker-affinity.mjs',
            '--total-records=200', '--workers=1', '--crud-operations=10', '--id-mode=generated'], {
            cwd: new URL('../', import.meta.url), timeout: 25000, maxBuffer: 1024 * 1024,
            env: { ...process.env, BENCH_CHECKPOINT_MS: '10', BENCH_PERSISTENCE: 'local', BENCH_OUTPUT_DIR: output }
        })
        const result = JSON.parse(await readFile(join(output, 'result.json'), 'utf8'))
        const phases = JSON.parse(await readFile(join(output, 'phase-snapshots.json'), 'utf8'))
        assert.equal(result.status, 'passed')
        assert.equal(result.checkpointFailure, undefined)
        assert.equal(result.uuidExistence.checksAtIndexReady, 0)
        assert.equal(result.uuidExistence.physicalAccessAtIndexReady, 0)
        assert.equal(result.correctness.uuidModeVerified, true)
        assert.equal(phases.snapshots.length, result.phaseSnapshots.length)
        assert.ok(phases.snapshots.some(s => s.label === 'periodic'))
        assert.ok(phases.snapshots.some(s => s.label === 'index-ready'))
        for (let i=1; i<phases.snapshots.length; i++)
            assert.ok(phases.snapshots[i].elapsedMs >= phases.snapshots[i-1].elapsedMs)
    } finally { await rm(output, { recursive: true, force: true }) }
})
