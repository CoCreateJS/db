import { compileQuery, queryData, searchData, sortData, compileGroup, dotNotationToObject } from '@cocreate/utils'

const path = key => key.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean).join('.')
const scalar = value => value === null || ['string', 'number', 'boolean'].includes(typeof value)
const type = value => value === null ? 'null' : typeof value
const owns = (object, key) => object && typeof object === 'object' && Object.hasOwn(object, key)

// Bounds only narrow types for which the shared predicate cannot match outside
// the range. Other types are evaluated too, preserving Utils coercion semantics.
function ranges(condition, sourceType) {
    const equality = scalar(condition) ? { value: condition } : owns(condition, '$eq') && scalar(condition.$eq) ? { value: condition.$eq } : undefined
    if (equality) return type(equality.value) === sourceType ? [[equality.value, equality.value]] : []
    if (owns(condition, '$in')) {
        const choices = Array.isArray(condition.$in) ? condition.$in : [condition.$in]
        if (choices.every(scalar)) return [...new Set(choices)].filter(value => type(value) === sourceType).map(value => [value, value])
    }
    const lower = [], upper = []
    for (const key of ['$gt', '$gte']) if (owns(condition, key)) lower.push(condition[key])
    for (const key of ['$lt', '$lte']) if (owns(condition, key)) upper.push(condition[key])
    const bounds = [...lower, ...upper]
    if (bounds.length && bounds.every(value => type(value) === sourceType && scalar(value))) {
        const min = lower.reduce((a, b) => a === undefined || b > a ? b : a, undefined)
        const max = upper.reduce((a, b) => a === undefined || b < a ? b : a, undefined)
        return min !== undefined && max !== undefined && min > max ? [] : [[min, max]]
    }
    return [[undefined, undefined]]
}

// Keep a bounded sorted prefix using the canonical Utils comparator.
// Batch compaction avoids sorting on every insertion and preserves tie order.
export function boundedResults(sort, capacity) {
    const rows = []
    const bounded = Number.isSafeInteger(capacity) && capacity > 0
    // Keep small pages bounded without repeatedly sorting tiny batches when
    // many documents match. The fixed floor limits compaction work while the
    // retained set remains independent of the total candidate count.
    const batch = bounded ? Math.max(4096, capacity) : Infinity
    let count = 0
    const compact = () => {
        sortData(rows, sort)
        if (bounded && rows.length > capacity) rows.length = capacity
    }
    return {
        add(row) {
            count++
            rows.push(row)
            if (bounded && rows.length - capacity >= batch) compact()
        },
        finish() { compact(); return rows },
        get count() { return count }
    }
}

/** Execute index algebra, ordering and pagination before fetching payloads. */
export default async function* getLeaves(plan, operation) {
    if (plan?.kind !== 'query') throw new TypeError('Tree.getLeaves requires a query plan')
    const group = plan.group == null ? undefined : compileGroup(plan.group)
    const ownOperation = !operation
    operation ??= this.operation()
    const roots = plan.fields.filter(field => field.key === '_tree' && field.type === 'string')
    const rootIndex = roots.length ? this.readIndex('_tree', 'string') : undefined
    const rootEntries = async function* () {
        if (rootIndex) for await (const entry of rootIndex.scan(plan.target, plan.target)) yield entry.uuid
    }
    let universe
    const all = async () => {
        if (universe) return universe
        universe = new Set()
        if (rootIndex) {
            for await (const entry of rootIndex.scan(plan.target, plan.target)) universe.add(entry.uuid)
        }
        return universe
    }
    const inScope = uuid => {
        if (universe) return universe.has(uuid)
        if (!rootIndex) return false
        if (rootIndex.lookupResident(plan.target, uuid)) return true
        return rootIndex.lookup(plan.target, uuid)
    }
    const fieldEntries = async function* (node) {
        const condition = { value: node.condition }
        const missing = queryData({}, condition)
        if (node.key === 'uuid') {
            const equal = typeof node.condition === 'string' ? node.condition : node.condition?.$eq
            if (typeof equal === 'string') { if (queryData({ value: equal }, condition)) yield equal; return }
            for (const uuid of await all()) if (queryData({ value: uuid }, condition)) yield uuid
            return
        }
        const present = missing ? new Set() : undefined
        let previous = Symbol(), accepted = false
        for (const source of node.sources) {
            const index = this.readIndex(source.key, source.type)
            for (const [min, max] of missing ? [[undefined, undefined]] : ranges(node.condition, source.type)) {
                const directory = await this.populateRootBranch(source.key, source.type)
                const entries = async function* () {
                    if (!directory) return
                    for await (const reference of directory.select(min, max)) {
                        const branch = directory.terminals.get(reference.uuid)
                        if (branch) yield* index.scan(min, max, branch)
                    }
                }
                for await (const entry of entries()) {
                    present?.add(entry.uuid)
                    if (!Object.is(previous, entry.value)) { previous = entry.value; accepted = queryData({ value: entry.value }, condition) }
                    if (accepted) yield entry.uuid
                }
            }
        }
        if (missing) for (const uuid of await all()) if (!present.has(uuid)) yield uuid
    }.bind(this)
    const field = async node => {
        const ids = new Set()
        for await (const uuid of fieldEntries(node)) ids.add(uuid)
        return { ids, exact: true }
    }
    const evaluate = async node => {
        if (node.kind === 'none') return { ids: new Set(), exact: true }
        if (node.kind === 'all') return { ids: undefined, exact: true }
        if (node.kind === 'residual') return { ids: undefined, exact: false }
        if (node.kind === 'field') return field(node)
        if (node.kind === 'not') {
            const child = await evaluate(node.node)
            if (!child.exact) return { ids: undefined, exact: false }
            return { ids: child.ids === undefined ? new Set() : new Set([...await all()].filter(uuid => !child.ids.has(uuid))), exact: true }
        }
        const intersection = node.kind === 'and'
        let ids = intersection ? undefined : new Set(), exact = true
        const nodes = intersection ? [...node.nodes].sort((a, b) => (a.estimate ?? Infinity) - (b.estimate ?? Infinity)) : node.nodes
        for (const node of nodes) {
            const child = await evaluate(node)
            exact &&= child.exact
            if (intersection) {
                if (child.ids !== undefined) {
                    if (ids === undefined) ids = child.ids
                    else for (const uuid of ids) if (!child.ids.has(uuid)) ids.delete(uuid)
                }
                if (ids?.size === 0) return { ids, exact: true }
            } else {
                if (child.ids === undefined) {
                    if (child.exact) return { ids: undefined, exact: true }
                    ids = undefined
                } else if (ids !== undefined) for (const uuid of child.ids) ids.add(uuid)
            }
        }
        return { ids, exact }
    }
    const covered = node => node.kind !== 'residual' &&
        (node.nodes ? node.nodes.every(covered) : node.node ? covered(node.node) : true)
    const cached = new Map()
    const contains = async (node, uuid) => {
        if (node.kind === 'all') return true
        if (node.kind === 'none') return false
        if (node.kind === 'and') { for (const child of node.nodes) if (!await contains(child, uuid)) return false; return true }
        if (node.kind === 'or') { for (const child of node.nodes) if (await contains(child, uuid)) return true; return false }
        if (node.kind === 'not') return !await contains(node.node, uuid)
        if (node.key === 'uuid') return queryData({ value: uuid }, { value: node.condition })
        const equal = scalar(node.condition) ? [node.condition] : owns(node.condition, '$eq') && scalar(node.condition.$eq) ? [node.condition.$eq]
            : owns(node.condition, '$in') ? (Array.isArray(node.condition.$in) ? node.condition.$in : [node.condition.$in]) : undefined
        if (equal?.every(scalar)) {
            for (const value of equal) for (const source of node.sources) {
                if (source.type !== type(value)) continue
                const index = this.readIndex(source.key, source.type)
                const entry = index.lookupResident(value, uuid) ?? await index.lookup(value, uuid)
                if (entry && queryData({ value: entry.value }, { value: node.condition })) return true
            }
            return false
        }
        if (!cached.has(node)) cached.set(node, evaluate(node))
        const selected = await cached.get(node)
        return selected.ids === undefined || selected.ids.has(uuid)
    }
    const stream = node => {
        // The planner often wraps one predicate in several logical nodes.
        // A field cursor can be consumed without forwarding each UUID through them.
        while ((node.kind === 'and' || node.kind === 'or') && node.nodes.length === 1) node = node.nodes[0]
        if (node.kind === 'field') return fieldEntries(node)
        if (node.kind === 'all') return rootEntries()
        return compoundStream(node)
    }
    const compoundStream = async function* (node) {
        if (node.kind === 'none') return
        if (node.kind === 'or') { for (const child of node.nodes) yield* stream(child) }
        else if (node.kind === 'not') { for await (const uuid of rootEntries()) if (!await contains(node.node, uuid)) yield uuid }
        else {
            const nodes = [...node.nodes].sort((a, b) => (a.estimate ?? Infinity) - (b.estimate ?? Infinity))
            if (!nodes.length) { yield* rootEntries(); return }
            for await (const uuid of stream(nodes[0])) {
                let matches = true
                for (let i = 1; i < nodes.length; i++) if (!await contains(nodes[i], uuid)) { matches = false; break }
                if (matches) yield uuid
            }
        }
    }
    try {
        const catalog = roots.length === 1 ? roots[0] : undefined
        const rootCount = catalog?.count
        // A catalog can index several root types. Its total applies when all entries have the requested type.
        if (!group && plan.countMatches && !plan.mutating && plan.expression.kind === 'all' &&
            plan.search === undefined && (rootCount === 0 || catalog?.min === plan.target && catalog?.max === plan.target) &&
            !this.pendingIndex.size &&
            !this.deleted.size && Number.isSafeInteger(rootCount)) {
            plan.count = rootCount
        }
        const cursor = !plan.mutating && !plan.sort.length && plan.search === undefined && covered(plan.expression) ? stream(plan.expression) : undefined
        const scopeKnown = plan.expression.kind === 'all' || plan.expression.kind === 'not'
        const selected = cursor ? { exact: true } : await evaluate(plan.expression)
        const ids = cursor ? undefined : selected.ids ?? await all()
        if (!cursor && !ids.size) return
        const sortCovered = plan.sort.every(({ key, near }) => {
            if (near !== undefined) return false
            const prefix = path(key) + '.'
            return !plan.fields.some(field => path(field.key).startsWith(prefix))
        })
        const residual = !selected.exact || plan.search !== undefined
        const matches = residual || plan.sort.length && !sortCovered || this.pendingIndex.size ? compileQuery(plan.query) : undefined
        plan.exact = selected.exact
        plan.matched = 0
        if (plan.sort.length && (!sortCovered || residual)) {
            // Unsupported predicates/container sort keys require document values.
            const results = boundedResults([...plan.sort, { key: 'uuid', direction: 'asc' }], group ? Infinity : plan.start + plan.limit)
            for (const uuid of ids) {
                const member = inScope(uuid)
                if (member !== true && !(await member)) continue
                const leaf = await this.getLeaf(uuid)
                if (leaf && !this.deleted.has(uuid) && (matches ?? (leaf => queryData(leaf, plan.query)))(leaf) && searchData(leaf, plan.search)) results.add(leaf)
            }
            const rows = results.finish()
            if (group) {
                let returned = 0
                for (const leaf of rows) {
                    if (!group(leaf)) continue
                    if (++plan.matched <= plan.start || returned >= plan.limit) continue
                    returned++
                    yield leaf
                }
            } else {
                plan.matched = results.count
                yield* rows.slice(plan.start, plan.start + plan.limit)
            }
            return
        }
        const groups = plan.group == null ? [] : Array.isArray(plan.group) ? plan.group : [plan.group]
        const groupKeys = groups.filter(({ limit = 1 }) => limit !== 0).map(({ key }) => key)
        // Only reconstruct scalar, top-level grouping keys from settled indexes.
        // Container and nested keys retain the document-based fallback.
        const groupCovered = groupKeys.length > 0 && !plan.mutating && !residual &&
            !this.pendingIndex.size && groupKeys.every(key =>
                key === 'uuid' || (!/[.\[\]]/.test(key) &&
                    plan.fields.some(field => field.key === key) &&
                    !plan.fields.some(field => path(field.key).startsWith(key + '.') ||
                        field.key === key && !['string', 'number', 'boolean', 'null'].includes(field.type))))
        let ordered = cursor
        let rows
        if (plan.sort.length) {
            rows = new Map([...ids].map(uuid => [uuid, { uuid }]))
            const keys = new Set(plan.sort.map(({ key }) => key))
            if (groupCovered) for (const key of groupKeys) keys.add(key)
            for (const key of keys) {
                if (key === 'uuid') continue
                const sortPath = path(key)
                for (const source of plan.fields) {
                    if (path(source.key) !== sortPath) continue
                    const index = this.readIndex(source.key, source.type)
                    for await (const entry of index.scan()) {
                        const row = rows.get(entry.uuid)
                        if (row) dotNotationToObject({ [key]: entry.value }, row)
                    }
                }
            }
            ordered = sortData([...rows.values()], [...plan.sort, { key: 'uuid', direction: 'asc' }]).map(row => row.uuid)
        } else if (!cursor) ordered = [...ids].sort()
        let returned = 0
        const seen = new Set()
        for await (const uuid of ordered) {
            if (seen.has(uuid) || this.deleted.has(uuid)) continue
            seen.add(uuid)
            if (!(cursor && scopeKnown)) {
                const member = inScope(uuid)
                if (member !== true && !(await member)) continue
            }
            // Settled, covered predicates have already been evaluated by indexes.
            // Pending mutations and residual predicates still need current data.
            const pending = this.pendingIndex.has({ uuid })
            let leaf
            if (residual || pending) {
                leaf = await this.getLeaf(uuid)
                if (!leaf || this.deleted.has(uuid) || !(matches ?? (leaf => queryData(leaf, plan.query)))(leaf) || !searchData(leaf, plan.search)) continue
            }
            if (group) {
                if (groupCovered && rows && !pending && !leaf) {
                    if (!group(rows.get(uuid))) continue
                } else {
                    leaf ??= await this.getLeaf(uuid)
                    if (!leaf || this.deleted.has(uuid) || !group(leaf)) continue
                }
            }
            plan.matched++
            if (plan.matched <= plan.start || returned >= plan.limit) continue
            leaf ??= await this.getLeaf(uuid)
            if (!leaf || this.deleted.has(uuid)) continue
            yield leaf
            if (++returned >= plan.limit && (!plan.countMatches || plan.count !== undefined)) break
        }
    } finally { if (ownOperation) await operation.release() }
}
