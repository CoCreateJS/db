const keyOf = request => [request.organizationId ?? '', request.seed ?? '', request.kind, request.uuid ?? ''].join('/')

export const leafPath = (uuid, organizationId, primary) => `${organizationId ?? ''}/${primary ?? ''}/leaf/${uuid}`

/** Small synchronous persistence port for DB and Tree tests. It has no DB-facing queue API. */
export class MemoryDisk {
    constructor(config) {
        this.files = new Map()
        this.events = []
        if (config !== undefined) this.files.set('seeds/', structuredClone(config.seeds ?? config))
    }

    async execute(request) { return this.access(request) }

    async access(request) {
        const { operation, kind } = request
        if (operation === 'clear') { this.files.clear(); return true }
        if (operation === 'list') {
            const prefix = request.path ?? ''
            return [...this.files.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)).filter(Boolean)
        }
        const key = keyOf(request)
        const seed = request.seed
        request.path ??= kind === 'leaf' ? leafPath(request.uuid, request.organizationId, seed) :
            kind === 'branch' || kind === 'root' ? `${request.organizationId ?? ''}/${seed ?? ''}/${kind}/${request.uuid}` :
            kind === 'sprout' ? `${request.organizationId ?? ''}/${seed ?? ''}/sprout.json` :
            kind === 'sprouts' ? `${request.organizationId ?? ''}/sprouts.json` : undefined
        this.events.push(`${kind}-${operation}`)
        if (operation === 'read') {
            const source = this.files.get(key)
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

    async idle() {}
    hasLeaf(uuid) { return [...this.files.keys()].some(path => path.endsWith(`/leaf/${uuid}`)) }
    readLeaf(uuid) { return [...this.files].find(([path]) => path.endsWith(`/leaf/${uuid}`))?.[1] }
}
