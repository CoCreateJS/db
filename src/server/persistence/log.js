import { isMissingDiskError } from './core.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const asBytes = data => typeof data === 'string' ? encoder.encode(data)
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : data instanceof ArrayBuffer ? new Uint8Array(data)
    : (() => { throw new TypeError('Harvest logs require serialized text or bytes') })()

/** One length-indexed, temporary leaf snapshot per primary. Physical I/O stays in the provider. */
export function createLeafLogs(access, resolvePath, readRange) {
    const states = new Map()
    const address = request => resolvePath({ ...request, operation: 'read', kind: 'root', uuid: request.primary }).replace(/root\.json$/, 'leaves.log')

    function indexBytes(data) {
        const bytes = asBytes(data)
        const newline = bytes.indexOf(10)
        return indexEntries(JSON.parse(decoder.decode(bytes.subarray(0, newline))), newline + 1)
    }

    function indexEntries(entries, position) {
        const leaves = new Map()
        for (const entry of entries) {
            entry.position = position
            leaves.set(entry.uuid, entry)
            position += entry.length
        }
        return { leaves, remaining: [...leaves.values()], cursor: 0 }
    }

    function load(path) {
        let state = states.get(path)
        if (!state) {
            state = access({ operation: 'read', kind: 'file', bytes: true }, path).then(indexBytes).catch(error => {
                if (isMissingDiskError(error)) return { leaves: new Map(), remaining: [], cursor: 0 }
                states.delete(path)
                throw error
            })
            states.set(path, state)
        }
        return state
    }

    const logs = {
        /** Read a pending leaf snapshot without falling back to its materialized file. */
        async resolve(request) {
            if (request.kind !== 'leaf') return undefined
            const path = address(request)
            const state = await load(path)
            const entry = state.leaves.get(request.uuid)
            if (!entry || entry.operation === 'delete') return undefined
            if (entry.persistenceGeneration !== request.persistenceGeneration) return undefined
            return await readRange(path, entry.position, entry.length)
        },
        async read(request, path) {
            if (request.kind !== 'leaf') return await access(request, path)
            const logPath = address(request)
            const state = await load(logPath)
            const entry = state.leaves.get(request.uuid)
            if (!entry) return await access(request, path)
            if (request.operation === 'has') return entry.operation !== 'delete'
            if (entry.operation === 'delete') return undefined
            try { return decoder.decode(await readRange(logPath, entry.position, entry.length)) }
            catch (error) { if (isMissingDiskError(error)) return await access(request, path); throw error }
        },
        async save(request, jobs, resolveData) {
            const entries = [], replacements = new Set(jobs.map(job => job.request.uuid))
            const path = address(request)
            const previous = await load(path)
            let position = 0
            async function* record(entry, data) {
                const header = encoder.encode(JSON.stringify(entry) + '\n')
                position += header.byteLength
                entries.push({ ...entry, position })
                yield header
                if (entry.length) yield data
                position += entry.length
            }
            async function* contents() {
                if (previous.remaining.length) {
                    for (const entry of previous.leaves.values()) {
                        if (replacements.has(entry.uuid)) continue
                        const { position, ...metadata } = entry
                        const data = entry.length ? await readRange(path, position, entry.length) : undefined
                        yield* record(metadata, data)
                    }
                }
                for (const { request: leaf } of jobs) {
                    const data = leaf.operation === 'delete' ? undefined : asBytes(await resolveData(leaf))
                    const entry = { uuid: leaf.uuid, operation: leaf.operation, length: data?.byteLength ?? 0,
                        ...(leaf.persistenceGeneration === undefined ? {} : { persistenceGeneration: leaf.persistenceGeneration }),
                        ...(leaf.revision === undefined ? {} : { revision: leaf.revision }) }
                    yield* record(entry, data)
                }
            }
            await access({ operation: 'write', kind: 'file', data: contents() }, path)
            const leaves = new Map(entries.map(entry => [entry.uuid, entry]))
            states.set(path, Promise.resolve({ leaves, remaining: entries, cursor: 0 }))
        },
        // Bounded batches let newly queued branches take priority on the next turn.
        async materialize(request, batchSize = 1) {
            const path = address(request)
            const state = await load(path)
            if (state.writing) return await state.writing
            state.writing = (async () => {
                const batch = state.remaining.slice(state.cursor, state.cursor + batchSize)
                const results = await Promise.allSettled(batch.map(async entry => {
                    const leaf = { ...request, kind: 'leaf', uuid: entry.uuid, operation: entry.operation,
                        ...(entry.persistenceGeneration === undefined ? {} : { persistenceGeneration: entry.persistenceGeneration }) }
                    if (entry.operation !== 'delete') leaf.data = await readRange(path, entry.position, entry.length)
                    await access(leaf, resolvePath(leaf))
                }))
                const failure = results.find(result => result.status === 'rejected')
                if (failure) throw failure.reason
                state.cursor += batch.length
                if (state.cursor < state.remaining.length) return false
                await access({ operation: 'delete', kind: 'file' }, path)
                states.set(path, Promise.resolve({ leaves: new Map(), remaining: [], cursor: 0 }))
                return true
            })()
            try { return await state.writing } finally { state.writing = undefined }
        },
        async write(request, path) {
            // A cold mutation must not leave an older restart log shadowing its file.
            if (request.kind === 'leaf' && await logs.recover(request))
                while (!await logs.materialize(request)) {}
            return await access(request, path)
        },
        async recover(request) {
            const state = await load(address(request))
            return state.remaining.length > 0
        },
        clear() { states.clear() }
    }
    return logs
}
