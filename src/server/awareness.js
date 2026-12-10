/** Volatile server/worker data location registry and direct UUID acquisition. */
export function createAwareness(server, send) {
    return new Awareness(server, send)
}

class Awareness {
    #server
    #send
    #registered = new Set()

    constructor(server, send) {
        this.#server = server
        this.#send = send
    }

    async register(request, entry, response) {
        const [target, operation] = String(request.execute ?? '').replace(/^db\./, '').split('.')
        if (target !== 'object' || entry.awarenessPrimary && request.array?.uuid === entry.awarenessPrimary ||
            !['create', 'read', 'update', 'delete'].includes(operation) ||
            !Array.isArray(response[target]) || typeof request.storage !== 'string' ||
            typeof request.database !== 'string') return
        const serverId = this.#server.id == null ? undefined : String(this.#server.id)
        if (!serverId) return
        const awarenessArray = await this.#array(request, entry, true)
        if (!awarenessArray) return
        const workerId = this.#server.workerId ?? 1
        const clusterId = this.#server.clusterId == null || this.#server.clusterId === ''
            ? undefined : this.#server.clusterId
        const scope = { organizationId: entry.uuid, storage: request.storage, database: request.database,
            array: { uuid: awarenessArray.uuid }, _dbAwareness: true }
        const leaves = [...new Map(response[target].filter(leaf => leaf?.uuid).map(leaf => [leaf.uuid, leaf])).values()]
        const records = leaves.filter(leaf => operation === 'delete' ||
            !this.#registered.has(`${entry.uuid}\0${serverId}\0${workerId}\0${leaf.uuid}`))
        if (!records.length) return
        const uuids = records.map(leaf => `awareness-${encodeURIComponent(serverId)}-${encodeURIComponent(leaf.uuid)}`)
        const lookup = await this.#send({ ...scope, execute: 'db.object.read',
            object: uuids.map(uuid => ({ uuid })) })
        if (!lookup.success) return
        const current = new Map((lookup.object ?? []).map(record => [record.leafId, record]))
        const create = [], update = [], remove = []
        for (const leaf of records) {
            const key = `${entry.uuid}\0${serverId}\0${workerId}\0${leaf.uuid}`
            const record = current.get(leaf.uuid)
            if (operation === 'delete') {
                if (!record) { this.#registered.delete(key); continue }
                const workers = (record.workers ?? []).filter(id => id !== workerId)
                if (workers.length) update.push({ uuid: record.uuid, workers })
                else remove.push({ uuid: record.uuid })
            } else if (!record) {
                create.push({ uuid: uuids[records.indexOf(leaf)], serverId, leafId: leaf.uuid, workers: [workerId],
                    ...(clusterId === undefined ? {} : { clusterId }) })
            } else if ((record.workers ?? []).includes(workerId)) {
                if (clusterId !== undefined && record.clusterId !== clusterId)
                    update.push({ uuid: record.uuid, clusterId })
                this.#registered.add(key)
            } else update.push({ uuid: record.uuid, '$addToSet.workers': workerId,
                ...(clusterId === undefined || record.clusterId === clusterId ? {} : { clusterId }) })
        }
        const publish = async (method, values) => {
            if (!values.length) return false
            const changed = await this.#send({ ...scope, execute: `db.object.${method}`, object: values })
            if (!changed.success) return false
            if (typeof this.#server.send === 'function') {
                try { await this.#server.send({ ...changed, organizationId: entry.uuid }) }
                catch (error) { console.error('DB awareness propagation failed:', error.message) }
            }
            return true
        }
        if (await publish('create', create)) for (const item of create)
            this.#registered.add(`${entry.uuid}\0${serverId}\0${workerId}\0${item.leafId}`)
        if (await publish('update', update)) for (const item of update) {
            const leafId = records.find(leaf => current.get(leaf.uuid)?.uuid === item.uuid)?.uuid
            if (leafId) {
                const key = `${entry.uuid}\0${serverId}\0${workerId}\0${leafId}`
                if (operation === 'delete') this.#registered.delete(key)
                else this.#registered.add(key)
            }
        }
        if (await publish('delete', remove)) for (const leaf of records) {
            const record = current.get(leaf.uuid)
            if (record && remove.some(item => item.uuid === record.uuid))
                this.#registered.delete(`${entry.uuid}\0${serverId}\0${workerId}\0${leaf.uuid}`)
        }
    }

    async acquire(request, entry, emptyResponse) {
        if (typeof this.#server.send !== 'function' || typeof request.storage !== 'string' ||
            typeof request.database !== 'string' ||
            String(request.execute).replace(/^db\./, '') !== 'object.read' || request.object?.uuid == null)
            return emptyResponse
        const awarenessArray = await this.#array(request, entry, true)
        const scope = { organizationId: entry.uuid, storage: request.storage, database: request.database,
            ...(awarenessArray ? { array: { uuid: awarenessArray.uuid } } : {}), _dbAwareness: true }
        let lookup = { success: true, object: [] }
        if (awarenessArray) {
            for (let attempt = 0; attempt < 4; attempt++) {
                lookup = await this.#send({ ...scope, execute: 'db.object.read',
                    filter: { query: { leafId: request.object.uuid }, limit: 0 } })
                if (!lookup.success || lookup.object?.length) break
                await new Promise(resolve => setTimeout(resolve, 0))
            }
        }
        const sources = lookup?.success ? lookup.object ?? [] : []
        const candidates = []
        for (const source of sources) {
            if (source.workers?.length)
                for (const worker of source.workers) candidates.push({ serverId: source.serverId, worker })
            else candidates.push({ serverId: source.serverId })
        }
        candidates.sort((left, right) => String(left.serverId).localeCompare(String(right.serverId)) ||
            Number(left.worker ?? 0) - Number(right.worker ?? 0))
        candidates.length = Math.min(candidates.length, 5)
        const bootstrap = this.#server.bootstrapPeer
        if (bootstrap && !candidates.some(item => item.serverId === bootstrap))
            candidates.push({ serverId: bootstrap })
        if (!candidates.some(item => item.broadcast)) candidates.push({ broadcast: true })
        const deadline = Date.now() + 3000
        const sendPeer = async location => {
            const remaining = deadline - Date.now()
            if (remaining <= 0) return undefined
            const peerRequest = { ...request, organizationId: entry.uuid, _dbAcquire: true,
                ...(location.broadcast ? { broadcast: true } : { server: location.serverId }),
                ...(location.worker === undefined ? {} : { worker: location.worker }) }
            let timer
            try {
                return await Promise.race([Promise.resolve(this.#server.send(peerRequest)),
                    new Promise(resolve => { timer = setTimeout(() => resolve(undefined),
                        location.broadcast ? remaining : Math.min(remaining, 500)) })])
            } finally { clearTimeout(timer) }
        }
        const comparable = value => {
            const copy = { ...value }
            delete copy.parent
            delete copy._tree
            return JSON.stringify(copy)
        }
        let bestValue, bestVersion = -Infinity, ambiguousVersion = false
        for (const location of candidates) {
            if (Date.now() >= deadline) break
            let remote
            try { remote = await sendPeer(location) } catch { continue }
            const value = remote?.success && remote.object?.find(item => item?.uuid === request.object.uuid)
            if (!value) continue
            const version = Date.parse(value.updated?.on ?? value.updated ?? '')
            if (!bestValue || Number.isFinite(version) && version > bestVersion) {
                bestValue = value
                bestVersion = Number.isFinite(version) ? version : -Infinity
                ambiguousVersion = false
            } else if (Number.isFinite(version) && version === bestVersion && comparable(value) !== comparable(bestValue)) {
                ambiguousVersion = true
            }
        }
        if (!bestValue || ambiguousVersion && Number.isFinite(bestVersion)) return emptyResponse
        const { server: _server, worker: _worker, _dbAcquire: _acquire, _dbAwareness: _awareness, ...sourceRequest } = request
        const localValue = { ...bestValue }
        delete localValue.parent
        delete localValue._tree
        const restored = await this.#send({ ...sourceRequest, execute: 'db.object.create', object: localValue,
            _dbAcquire: true })
        if (!restored.success) {
            const fresh = await this.#send({ ...request, _dbAcquire: true, _dbAwareness: true })
            return fresh.object?.length ? fresh : emptyResponse
        }
        const acquired = await this.#send({ ...request, _dbAcquire: true, _dbAwareness: true })
        if (acquired.object?.length) {
            await this.register({ ...request, execute: 'db.object.read' }, entry, acquired)
            return acquired
        }
        return emptyResponse
    }

    async #array(request, entry, create) {
        if (entry.awarenessUuid) return { uuid: entry.awarenessUuid }
        const scope = { organizationId: entry.uuid, storage: request.storage, database: request.database,
            _dbAwareness: true }
        let result = await this.#send({ ...scope, execute: 'db.array.read', filter: { query: { name: 'awareness' }, limit: 1 } })
        let array = result.success && result.array?.find(item => item.name === 'awareness')
        const uuid = `awareness-${encodeURIComponent(entry.uuid)}-${encodeURIComponent(request.storage)}-${encodeURIComponent(request.database)}`
        if (!array && create) {
            result = await this.#send({ ...scope, execute: 'db.array.create', array: { uuid, name: 'awareness' } })
            array = result.success && result.array?.find(item => item.name === 'awareness')
            if (array && typeof this.#server.send === 'function') {
                try { await this.#server.send({ ...result, organizationId: entry.uuid }) }
                catch (error) { console.error('DB awareness array propagation failed:', error.message) }
            }
        }
        if (!array && create) {
            result = await this.#send({ ...scope, execute: 'db.array.read', array: { uuid } })
            array = result.success && result.array?.find(item => item.uuid === uuid)
        }
        if (!array?.uuid) return undefined
        entry.awarenessUuid = array.uuid
        entry.awarenessPrimary = array.uuid
        entry.awarenessParentPrimary = array.parent
        return array
    }
}
