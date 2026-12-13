import { isMissingDiskError } from './core.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const asBytes = data => typeof data === 'string' ? encoder.encode(data)
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : data instanceof ArrayBuffer ? new Uint8Array(data)
    : (() => { throw new TypeError('Harvest logs require serialized text or bytes') })()

/** One length-indexed, temporary leaf snapshot per primary. Physical I/O stays in the provider. */
export function createLeafLogs(access, resolvePath, readRange, withReader) {
    const states = new Map()
    const replacing = new Map()
    const address = request => resolvePath({ ...request, operation: 'read', kind: 'root', uuid: request.primary }).replace(/root\.json$/, 'leaves.log')

    function positionOf(state, target) {
        let position = 0
        for (const entry of state.leaves.values()) {
            position += entry.headerLength
            if (entry === target) return position
            position += entry.length
        }
        throw new Error('Missing log entry')
    }

    async function indexLog(path) {
        return withReader(path, async (read, size) => {
        const leaves = new Map()
        let position = 0
        for (;;) {
            let header = ''
            let headerLength = 0
            for (;;) {
                const bytes = await read(position + headerLength, 1024, true)
                if (!bytes.byteLength) {
                    if (headerLength) throw new Error('Incomplete log header')
                    return { leaves, remaining: [...leaves.values()], cursor: 0 }
                }
                const newline = bytes.indexOf(10)
                const length = newline < 0 ? bytes.byteLength : newline
                // Headers contain UTF-8 JSON; collect bytes before decoding.
                header += Array.from(bytes.subarray(0, length), byte => String.fromCharCode(byte)).join('')
                headerLength += length + (newline < 0 ? 0 : 1)
                if (newline >= 0) break
            }
            const entry = JSON.parse(decoder.decode(Uint8Array.from(header, char => char.charCodeAt(0))))
            if (typeof entry.uuid !== 'string' || !entry.uuid || !['write', 'delete'].includes(entry.operation) || !Number.isSafeInteger(entry.length) || entry.length < 0 || (entry.operation === 'delete' && entry.length !== 0) || leaves.has(entry.uuid)) throw new Error('Invalid log record')
            if (position + headerLength + entry.length > size) throw new Error('Incomplete log record')
            // Recovered revisions belong to a previous runtime and cannot certify resident contents.
            delete entry.revision
            delete entry.persistenceGeneration
            entry.recovered = true
            entry.headerLength = headerLength
            leaves.set(entry.uuid, entry)
            position += headerLength + entry.length
        }
        })
    }

    function load(path) {
        let state = states.get(path)
        if (!state) {
            state = indexLog(path).catch(error => {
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
            if (entry.revision !== request.revision) return undefined
            return await readRange(path, positionOf(state, entry), entry.length)
        },
        async read(request, path) {
            if (request.kind !== 'leaf') return await access(request, path)
            const logPath = address(request)
            for (;;) {
                const replacement = replacing.get(logPath)
                if (replacement) await replacement
                const snapshot = load(logPath)
                let value, failure
                try { value = await logs.readSnapshot(request, path, await snapshot) } catch (error) { failure = error }
                if (replacing.has(logPath) || states.get(logPath) !== snapshot) continue
                if (failure) throw failure
                return value
            }
        },
        async readSnapshot(request, path, state) {
            if (request.kind !== 'leaf') return await access(request, path)
            const logPath = address(request)
            const entry = state.leaves.get(request.uuid)
            if (!entry) return await access(request, path)
            if (request.operation === 'has') return entry.operation !== 'delete'
            if (entry.operation === 'delete') return undefined
            try {
                const data = await readRange(logPath, positionOf(state, entry), entry.length)
                return request.bytes ? data : decoder.decode(data)
            }
            catch (error) { if (isMissingDiskError(error)) return await access(request, path); throw error }
        },
        async save(request, jobs, resolveData) {
            const entries = [], replacements = new Set(jobs.map(job => job.request.uuid))
            const path = address(request)
            const previous = await load(path)
            async function* record(entry, data) {
                const header = encoder.encode(JSON.stringify(entry) + '\n')
                entries.push({ ...entry, headerLength: header.byteLength })
                yield header
                if (entry.length) yield data
            }
            async function* contents() {
                if (previous.remaining.length) {
                    let position = 0
                    for (const entry of previous.leaves.values()) {
                        position += entry.headerLength
                        if (!replacements.has(entry.uuid)) {
                            const { headerLength, ...metadata } = entry
                            const data = entry.length ? await readRange(path, position, entry.length) : undefined
                            yield* record(metadata, data)
                        }
                        position += entry.length
                    }
                }
                for (const job of jobs) {
                    const leaf = { ...job.request }
                    const data = leaf.operation === 'delete' ? undefined : asBytes(await resolveData(leaf))
                    const entry = { uuid: leaf.uuid, operation: leaf.operation, length: data?.byteLength ?? 0,
                        ...(leaf.persistenceGeneration === undefined ? {} : { persistenceGeneration: leaf.persistenceGeneration }),
                        ...(leaf.revision === undefined ? {} : { revision: leaf.revision }) }
                    yield* record(entry, data)
                }
            }
            let release
            replacing.set(path, new Promise(resolve => { release = resolve }))
            try {
                await access({ operation: 'write', kind: 'file', data: contents() }, path)
                const leaves = new Map(entries.map(entry => [entry.uuid, entry]))
                states.set(path, Promise.resolve({ leaves, remaining: entries, cursor: 0 }))
            } finally {
                replacing.delete(path)
                release()
            }
        },
        // Bounded batches let newly queued branches take priority on the next turn.
        async materialize(request, batchSize = 1) {
            const path = address(request)
            const state = await load(path)
            if (state.writing) return await state.writing
            state.writing = (async () => {
                const batch = state.remaining.slice(state.cursor, state.cursor + batchSize)
                // Sequential progress only; the UUID index remains length-only.
                let position = state.materializedBytes ?? 0
                const results = await Promise.allSettled(batch.map(async entry => {
                    const start = position + entry.headerLength
                    position = start + entry.length
                    const leaf = { path: request.path, organizationId: request.organizationId, primary: request.primary, kind: 'leaf', uuid: entry.uuid, operation: entry.operation,
                        ...(entry.recovered ? { recovered: true } : {}),
                        ...(entry.persistenceGeneration === undefined ? {} : { persistenceGeneration: entry.persistenceGeneration }),
                        ...(entry.revision === undefined ? {} : { revision: entry.revision }) }
                    if (entry.operation !== 'delete') leaf.data = await readRange(path, start, entry.length)
                    await access(leaf, resolvePath(leaf))
                }))
                const failure = results.find(result => result.status === 'rejected')
                if (failure) throw failure.reason
                state.cursor += batch.length
                state.materializedBytes = position
                if (state.cursor < state.remaining.length) return false
                await access({ operation: 'delete', kind: 'file' }, path)
                states.delete(path)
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
        async deleted(request) {
            if (request.kind !== 'leaf') return false
            return (await load(address(request))).leaves.get(request.uuid)?.operation === 'delete'
        },
        async recover(request) {
            const state = await load(address(request))
            return state.remaining.length > 0
        },
        clear() { states.clear() }
    }
    return logs
}
