import { persistenceRequest } from '../persistence.js'
import { Tree } from './tree/index.js'
import { treeContexts } from './tree/context.js'

/** Instance-local Trees, indexing, storage queues and harvesting. */
export class Trees {
    constructor(options = {}) {
        this.options = options
        this.organizations = new Map()
        this.harvesting = false
        this.harvestQueue = Promise.resolve()
        this.harvested = 0
    }

    get pendingIndexCount() {
        let count = 0
        for (const tables of this.organizations.values()) for (const tree of tables.values())
            count += treeContexts.get(tree)?.pendingIndexCount ?? 0
        return count
    }

    get pendingPersistenceCount() {
        let count = 0
        for (const tables of this.organizations.values()) for (const tree of tables.values())
            count += treeContexts.get(tree)?.pendingPersistenceCount ?? 0
        return count
    }

    async get(organizationId, uuid, config) {
        let tables = this.organizations.get(organizationId)
        if (!tables) this.organizations.set(organizationId, tables = new Map())
        let tree = tables.get(uuid)
        if (treeContexts.has(tree)) { this.#idle(tree); tree = tables.get(uuid) }
        if (!tree) {
            tree = new Tree()
            tree.uuid = uuid
            tree.organizationId = organizationId
            if (this.options.persistence) tree.persistence = this.options.persistence
            if (this.options.planner) tree.planner = this.options.planner
            if (this.options.execute) tree.execute = this.options.execute
            tables.set(uuid, tree)
        }
        try {
            await tree.init(config)
            if (config && treeContexts.has(tree) && JSON.stringify(tree.config.roots) !== JSON.stringify(config.roots))
                await treeContexts.get(tree).configureRoots(config.roots)
        }
        catch (error) { if (tables.get(uuid) === tree) tables.delete(uuid); throw error }
        treeContexts.get(tree).onIndexed = () => this.#idle(tree)
        return tree
    }

    #idle(tree) {
        if ((this.options.diskFirst || treeContexts.get(tree).diskFirst) && treeContexts.get(tree).canDrop)
            this.organizations.get(tree.organizationId)?.delete(tree.uuid)
        this.scheduleHarvest()
    }

    status(organizationId) {
        const trees = []
        for (const [id, tables] of this.organizations) {
            if (organizationId !== undefined && id !== organizationId) continue
            for (const tree of tables.values()) {
                const context = treeContexts.get(tree)
                trees.push({ organization_id: id, uuid: tree.uuid, weight: tree.weight, active: tree.active,
                    pendingIndexCount: context?.pendingIndexCount ?? 0, pendingPersistenceCount: context?.pendingPersistenceCount ?? 0, canDrop: context?.canDrop ?? false,
                    leafCount: context?.leafCount ?? 0 })
            }
        }
        return { trees, pendingIndexCount: trees.reduce((sum, tree) => sum + tree.pendingIndexCount, 0),
            pendingPersistenceCount: trees.reduce((sum, tree) => sum + tree.pendingPersistenceCount, 0), harvested: this.harvested }
    }

    #lowestWeight(organizationId, attempted = new Set(), ready = false) {
        let candidate
        for (const [id, tables] of this.organizations) {
            if (organizationId !== undefined && id !== organizationId) continue
            for (const tree of tables.values()) {
                if (attempted.has(tree) || !(ready ? treeContexts.get(tree)?.canDrop : treeContexts.get(tree)?.canHarvest)) continue
                if (!candidate || tree.weight < candidate.weight ||
                    tree.weight === candidate.weight && tree.uuid.localeCompare(candidate.uuid) < 0) candidate = tree
            }
        }
        return candidate
    }

    async #prepareHarvest(tree) {
        const context = treeContexts.get(tree)
        if (!context?.canHarvest) return false
        if (!context.pendingPersistenceCount) return true
        tree.active++
        try {
            await tree.persistence.execute(persistenceRequest(tree, { operation: 'harvest', kind: 'branch', uuid: tree.uuid }))
        } catch (error) { console.error(error); return false }
        finally { tree.active-- }
        return true
    }

    async harvest({ organization_id, uuid, limit = Infinity, pressure = false } = {}) {
        if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0)) throw new TypeError('Harvesting limit must be a non-negative integer')
        let count = 0
        const remove = async tree => {
            if (!await this.#prepareHarvest(tree) || pressure && !this.harvesting || !treeContexts.get(tree)?.canDrop || this.organizations.get(tree.organizationId)?.get(tree.uuid) !== tree) return
            this.organizations.get(tree.organizationId).delete(tree.uuid)
            count++
        }
        if (limit === Infinity && uuid === undefined) {
            for (const [id, tables] of this.organizations) {
                if (organization_id !== undefined && id !== organization_id) continue
                for (const tree of tables.values()) await remove(tree)
            }
        } else {
            const attempted = new Set()
            while (count < limit) {
                const tree = uuid === undefined ? this.#lowestWeight(organization_id, attempted) : this.organizations.get(organization_id)?.get(uuid)
                if (!tree) break
                attempted.add(tree)
                await remove(tree)
                if (uuid !== undefined) break
            }
        }
        this.harvested += count
        if (count) this.options.onHarvest?.({ count })
        return { count }
    }

    scheduleHarvest() {
        if (!this.harvesting || this.scheduled) return
        this.scheduled = true
        let failed = false
        this.harvestQueue = (async () => {
            while (this.harvesting) {
                if (!(await this.harvest({ limit: 1, pressure: true })).count) break
                await new Promise(resolve => setTimeout(resolve, 0))
            }
        })().catch(error => { this.error = error; failed = true }).finally(() => {
            this.scheduled = false
            // An idle transition can call scheduleHarvest while this pass is still
            // marked scheduled. If that happens after the pass's last eligibility
            // check, the newly droppable tree would otherwise wait for another
            // pressure/idle event. Recheck after clearing the guard to close that gap.
            if (!failed && this.harvesting && this.#lowestWeight(undefined, new Set(), true))
                this.scheduleHarvest()
        })
    }

    async execute({ operation, organization_id, uuid, config, request, uuids, roots, root, name, limit, active, diskFirst }) {
        if (diskFirst !== undefined) this.options.diskFirst = diskFirst
        if (operation === 'status') return this.status(organization_id)
        if (operation === 'pressure') { this.harvesting = active; this.scheduleHarvest(); return { success: true } }
        if (operation === 'harvest') return this.harvest({ organization_id, uuid, limit })
        if (operation === 'lookup') {
            const found = []
            const tables = this.organizations.get(organization_id)
            for (const id of uuids) for (const tree of tables?.values() ?? []) {
                const leaf = treeContexts.get(tree)?.referenceLeaf(id)
                if (leaf) { found.push({ uuid: leaf.uuid, parent: leaf.parent, root: leaf.root, primary: tree.uuid }); break }
            }
            return found
        }
        if (operation === 'close') return await this.close(organization_id)
        if (operation === 'configure' && !this.organizations.get(organization_id)?.has(uuid)) return
        if (operation === 'drop') { this.organizations.get(organization_id)?.delete(uuid); return }
        // Protect the owner before initialization/storage can yield.
        const pending = this.get(organization_id, uuid, config)
        let tree = this.organizations.get(organization_id)?.get(uuid)
        if (!tree) {
            // Surface initialization failures instead of masking them with an active-counter TypeError.
            await pending
            tree = this.organizations.get(organization_id)?.get(uuid)
            if (!tree) throw new Error(`Tree initialization did not register ${organization_id}/${uuid}`)
        }
        tree.active++
        try {
            await pending
            const context = treeContexts.get(tree)
            switch (operation) {
                case 'execute': return await tree.execute(request)
                case 'hasRoot': return await context.hasRoot(request)
                case 'findRoot': return await context.findRoot(root, name)
                case 'listRoots': return await context.listRoots(root)
                case 'configure': return await context.configureRoots(roots)
                case 'occupied': return context.pendingIndexCount > 0 || context.pendingPersistenceCount > 0 || tree.active > 1 || context.leafCount > 0 ||
                    tree.config.indexes.some(index => index.key === 'root' && index.count > 0)
                default: throw new Error(`Unsupported Tree operation: ${operation}`)
            }
        } finally { tree.active--; if (treeContexts.has(tree)) this.#idle(tree) }
    }

    async close(organizationId) {
        if (organizationId === undefined) this.harvesting = false
        await this.harvestQueue
        if (this.error) throw this.error
        for (const [id, tables] of this.organizations) {
            if (organizationId !== undefined && id !== organizationId) continue
            await Promise.all([...tables.values()].map(tree => tree.close()))
            this.organizations.delete(id)
        }
        return { success: true }
    }
}
