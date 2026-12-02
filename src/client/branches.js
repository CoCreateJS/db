import { request, transact } from './store.js'

const stores = ['branches', 'leaves']
const isRecord = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype

function valueKey(value) {
    if (value === null) return ['null', 0]
    if (typeof value === 'boolean') return ['boolean', Number(value)]
    if (typeof value === 'string' || Number.isFinite(value)) return [typeof value, value]
}

function branchKey(field, value, uuid) {
    const key = valueKey(value)
    return key && [field, ...key, uuid]
}

export function updateBranches(branches, previous, leaf) {
    for (const [field, value] of Object.entries(previous ?? {})) {
        if (leaf && Object.is(value, leaf[field])) continue
        const key = branchKey(field, value, previous.uuid)
        if (key) branches.delete(key)
    }
    for (const [field, value] of Object.entries(leaf ?? {})) {
        if (previous && Object.is(value, previous[field])) continue
        const key = branchKey(field, value, leaf.uuid)
        if (key) branches.put(null, key)
    }
}

// Exact equality uses the branch index. Range comparisons in Utils may coerce
// values across types, so those queries take the shared predicate path.
export async function rangeRead(db, filter) {
    const predicates = isRecord(filter.query) ? Object.entries(filter.query) : []
    if (predicates.length !== 1 || filter.search !== undefined || filter.sort?.length) return
    const [[field, condition]] = predicates
    if (!field || /[.$\[]/.test(field)) return
    if (isRecord(condition) && (Object.keys(condition).length !== 1 || !Object.hasOwn(condition, '$eq'))) return
    const value = isRecord(condition) ? condition.$eq : condition
    const key = valueKey(value)
    if (!key || value === 0) return
    const start = filter.startingIndex ?? filter.index ?? 0
    const limit = filter.limit ?? 50
    const prefix = [field, ...key]
    const range = IDBKeyRange.bound(prefix, [...prefix, []])
    return transact(db, stores, 'readonly', async tx => {
        const branches = tx.objectStore('branches')
        const [ids, count] = await Promise.all([pageKeys(branches, range, start, limit), request(branches.count(range))])
        const store = tx.objectStore('leaves')
        const leaves = await Promise.all(ids.map(uuid => request(store.get(uuid))))
        return { leaves, start, limit, count }
    })
}

function pageKeys(store, range, start, limit) {
    return new Promise((resolve, reject) => {
        const scan = store.openKeyCursor(range)
        const ids = []
        let skip = start
        scan.onerror = () => reject(scan.error)
        scan.onsuccess = () => {
            const cursor = scan.result
            if (!cursor) { resolve(ids); return }
            if (skip) { cursor.advance(Math.min(skip, 0xffffffff)); skip -= Math.min(skip, 0xffffffff); return }
            ids.push(cursor.key[3])
            if (limit && ids.length >= limit) resolve(ids)
            else cursor.continue()
        }
    })
}
