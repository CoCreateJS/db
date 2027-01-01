import { persistencePath } from '../src/server/persistence/index.js'

const keyOf = request => request.path ?? persistencePath(request)
export const leafPath = (uuid, scope) => persistencePath({ operation: 'read', kind: 'leaf', organizationId: scope.organizationId,
    seeds: scope, uuid })

/** Small synchronous persistence port for DB and Tree tests. It has no DB-facing queue API. */
export class MemoryDisk {
    constructor(config) {
        this.files = new Map()
        this.events = []
        this.pending = new Set()
        if (config !== undefined) this.files.set('seeds/', structuredClone(config.seeds ?? config))
    }

    execute(request) {
        const pending = this.access(request)
        this.pending.add(pending)
        pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending))
        return pending
    }

    async access(request) {
        const { operation, kind } = request
        if (operation === 'clear') { this.files.clear(); return true }
        if (operation === 'list') {
            const prefix = request.path ?? ''
            return [...this.files.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)).filter(Boolean)
        }
        const key = keyOf(request)
        request.path = key
        this.events.push(`${kind}-${operation}`)
        if (operation === 'read') {
            const source = this.files.get(key)
            if (kind === 'binary' && request.bytes === true && source !== undefined &&
                (request.position !== undefined || request.length !== undefined)) {
                const bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : source
                const position = request.position ?? 0
                const end = request.length === undefined ? undefined : position + request.length
                return bytes.subarray(position, end)
            }
            if (!request.structured || source == null) return source
            const data = typeof source === 'string' ? JSON.parse(source) : structuredClone(source)
            if (typeof source === 'string') data.bytes = Buffer.byteLength(source)
            return data
        }
        if (operation === 'has') return this.files.has(key)
        if (operation === 'write') {
            const value = request.data
            let data = value
            if (value && typeof value === 'object' && ['sprouts', 'sprout', 'root', 'branch', 'leaf'].includes(kind) && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) {
                data = JSON.stringify(typeof value.getData === 'function' ? await value.getData() : value)
                const bytes = Buffer.byteLength(data)
                if (typeof value.setBytes === 'function') value.setBytes(bytes)
                else value.bytes = bytes
            }
            this.files.set(key, data)
            return { accepted: true }
        }
        if (operation === 'delete' || operation === 'invalidate') return this.files.delete(key)
        return undefined
    }

    async idle() {
        while (this.pending.size) {
            const results = await Promise.allSettled([...this.pending])
            const failure = results.find(result => result.status === 'rejected')
            if (failure) throw failure.reason
        }
    }
    hasLeaf(uuid) { return this.readLeaf(uuid) !== undefined }
    readLeaf(uuid) {
        for (const value of this.files.values()) {
            if (typeof value !== 'string') continue
            try { if (JSON.parse(value)?.object?.uuid === uuid) return value } catch {}
        }
    }
}
