import { after } from 'node:test'
import { Trees } from '../src/server/trees/index.js'
import { createConfiguration } from '../src/server/configuration.js'
import { treeContexts } from '../src/server/trees/tree/context.js'

const organizations = new Set()
const stores = new WeakMap()
after(async () => { for (const organization of organizations) await stores.get(organization).close(organization.uuid) })

export async function createTestTree(options = {}) {
    const { persistence, config, ...treeOptions } = options
    const store = new Trees({ persistence })
    const organization = await createOrganization(store, undefined, createConfiguration(config ?? treeOptions), { treeOptions })
    stores.set(organization, store)
    organizations.add(organization)
    return inspectOrganization(organization)
}

export async function createOrganization(store, uuid, config, options) {
    const entry = await store.getOrganization(uuid, entry => store.initializeOrganization(entry, config, options))
    return entry.organization
}

// Test-only inspection of the organization router and its independent engines.
export function inspectOrganization(organization, store = stores.get(organization)) {
    stores.set(organization, store)
    const tables = () => store.organizations.get(organization.uuid)?.trees ?? new Map()
    const engines = () => [...tables().values()]
    const contexts = () => engines().map(tree => treeContexts.get(tree)).filter(Boolean)
    const locate = async id => {
        for (const tree of engines()) if (treeContexts.get(tree)?.referenceLeaf(id)) return tree
        for (const tree of engines()) if (await tree.leaves.get(id)) return tree
    }
    const create = async (root, values, payload) => {
        const result = await organization.db.execute({ ...payload, execute: `${root}.create`, [root]: values })
        if (!result.success) throw new Error(result.error.join('; '))
        return result[root]
    }
    const proxy = new Proxy(organization, {
        get(target, property) {
            if (property === 'trees') return tables()
            if (property === 'pendingPersistenceCount') return store.status(organization.uuid).pendingPersistenceCount + (store.options.persistence?.queue?.[organization.uuid ?? 'roots']?.size ?? 0)
            if (property === 'pendingIndexCount') return store.status(organization.uuid).pendingIndexCount
            if (property === 'harvestCandidates') return engines().filter(tree => treeContexts.get(tree)?.canDrop)
            if (property === 'getTree') return uuid => {
                const tree = tables().get(uuid)
                if (!tree) throw new Error(`Tree is not resident: ${uuid}`)
                return tree
            }
            if (property === 'harvest') return options => store.harvest({ organizationId: organization.uuid, ...options })
            if (property === 'execute') return payload => organization.db.execute(payload)
            if (property === 'close') return () => store.close(organization.uuid)
            if (property === 'config') {
                const config = { roots: organization.roots, version: organization.version }
                config.indexes = engines().flatMap(tree => tree.config.indexes.map(index => ({ ...index, primary: tree.uuid })))
                config.diskFirst = false
                return config
            }
            if (property === 'leaves') return {
                get: async id => { const tree = await locate(id); return tree?.leaves.get(id) },
                has: async id => !!await locate(id)
            }
            if (property === 'createLeaf') return async (root, value, payload) => (await create(root, [value], payload))[0]
            if (property === 'createLeaves') return create
            if (property === 'getLeaf') return async id => (await locate(id))?.leaves.get(id)
            if (property === 'updateLeaf' || property === 'removeLeaf') return async (id, patch) => treeContexts.get(await locate(id))[property](id, patch)
            if (property === 'getPrimaryBranch') return async payload => {
                // Route a read without performing query I/O, then inspect its engine.
                const root = payload.execute.split('.')[0]
                const read = await organization.db.execute({ ...payload, execute: `${root}.read` })
                if (!read.success) throw Error(read.error.join('; '))
                const candidates = engines().filter(tree => Object.hasOwn(tree.config.roots, root))
                const matched = new Set(read[root].map(leaf => leaf.parent))
                const tree = candidates.find(candidate => matched.has(candidate.uuid)) ?? candidates[0]
                if (!tree) throw new Error(`No resident Tree handles root ${root}`)
                return await treeContexts.get(tree).getPrimaryBranch(payload)
            }
            if (property === 'getLeaves') return async function* (plan) {
                const tree = tables().get(plan.primary)
                if (!tree) throw new Error(`Tree is not resident: ${plan.primary}`)
                yield* treeContexts.get(tree).getLeaves(plan)
            }
            if (property === 'planner') return engines().at(-1)?.planner
            if (property === 'branches') return { get: async id => { for (const context of contexts()) { const branch = await context.branches.get(id); if (branch) return branch } } }
            if (property === 'range' || property === 'rangeLeaves') return async function* (...args) { for (const context of contexts()) yield* context[property](...args) }
            if (['visitLeaves','visitRange','visitRanges'].includes(property)) return async (...args) => { let count = 0; for (const context of contexts()) count += await context[property](...args); return count }
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
        },
        set(target, property, value) {
            if (property === 'persistence') for (const tree of engines()) tree[property] = value
            return Reflect.set(target, property, value, target)
        }
    })
    stores.set(proxy, store)
    return proxy
}

export function inspectTree(tree) {
    if (stores.has(tree)) return inspectOrganization(tree)
    return new Proxy(tree, {
        get(target, key) {
            const context = treeContexts.get(target)
            if (context && key in context) return context[key]
            const value = Reflect.get(target, key, target)
            return typeof value === 'function' ? value.bind(target) : value
        },
        set(target, key, value) {
            const context = treeContexts.get(target)
            if (context && key in context && key !== 'planner') { context[key] = value; return true }
            return Reflect.set(target, key, value, target)
        }
    })
}

export async function testOrganization(db, id) {
    const { databaseRuntimes } = await import('../src/server/context.js')
    const runtime = databaseRuntimes.get(db) ?? db
    return inspectOrganization(await db.organizations.get(id), runtime.trees)
}
