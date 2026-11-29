// Fresh processes, sequential cases: never overlap benchmark CPU or persistence work.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const option = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const after = resolve(option('after') ?? fileURLToPath(new URL('../../../', import.meta.url)))
const before = option('before')
if (!before) throw Error('Supply --before=<baseline DB checkout> and, for an archive, --before-commit=<revision>')
const output = resolve(option('output') ?? `${after}/test/benchmarks/providers/cocreatedb/results/storage-handoff-${Date.now()}`)
const repeats = Number(option('repeats') ?? 3)
const records = option('records') ?? '10000'
await mkdir(output, { recursive: true })
const execute = promisify(execFile)
for (const mode of ['blocked-persistence', 'memory']) for (let run = 1; run <= repeats; run++) {
    for (const [variant, directory] of [['before', resolve(before)], ['after', after]]) {
        const filename = `${variant}-${mode}-repeat${run}.json`
        console.log(filename)
        await execute(process.execPath, ['--expose-gc', `${directory}/test/benchmarks/diagnostics/storage-handoff.mjs`], {
            cwd: after, timeout: 300000, maxBuffer: 1024 * 1024,
            env: { ...process.env, BENCH_MODE: mode, BENCH_RECORDS: records,
                BENCH_OUTPUT: `${output}/${filename}`,
                ...(variant === 'before' && option('before-commit') ? { BENCH_SOURCE_COMMIT: option('before-commit') } : {}) }
        })
    }
}
console.log(`Results: ${output}`)
