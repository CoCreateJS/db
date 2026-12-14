const keyOf = request => [request.organizationId ?? '', request.root ?? request.primary ?? '', request.kind, request.uuid ?? ''].join('/')

export const leafPath = (uuid, organizationId, primary) => `${organizationId ?? ''}/${primary ?? ''}/leaf/${uuid}`

/** Small synchronous persistence port for DB and Tree tests. It has no DB-facing queue API. */
export class MemoryDisk {
    constructor(config) {
        this.files = new Map()
        this.events = []
        if (config !== undefined) this.files.set('roots/', structuredClone(config.roots ?? config))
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
        const root = request.root ?? request.primary
        request.path ??= kind === 'leaf' ? leafPath(request.uuid, request.organizationId, root) :
            kind === 'branch' ? `${request.organizationId ?? ''}/${root ?? ''}/branch/${request.uuid}` :
            kind === 'root' ? `${request.organizationId ?? ''}/${root ?? ''}/root.json` :
            kind === 'roots' ? `${request.organizationId ?? ''}/roots.json` : undefined
        this.events.push(`${kind}-${operation}`)
        if (operation === 'read') return this.files.get(key)
        if (operation === 'has') return this.files.has(key)
        if (operation === 'write') { this.files.set(key, request.data); return { accepted: true } }
        if (operation === 'delete' || operation === 'invalidate') return this.files.delete(key)
        return undefined
    }

    async close() {}
    hasLeaf(uuid) { return [...this.files.keys()].some(path => path.endsWith(`/leaf/${uuid}`)) }
    readLeaf(uuid) { return [...this.files].find(([path]) => path.endsWith(`/leaf/${uuid}`))?.[1] }
}
