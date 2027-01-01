import { compileQuery, queryData, searchData, sortData, compileGroup, dotNotationToObject, isEqualArray, isSupportedTypedArray } from '@cocreate/utils'
import { containsBinaryReference, isBinaryPath, isBinaryReference } from './binary.js'

const path = key => key.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean).join('.')
const scalar = value => value === null || ['string', 'number', 'boolean'].includes(typeof value)
const owns = (object, key) => object && typeof object === 'object' && Object.hasOwn(object, key)

const omittedQueryField = Symbol('omittedQueryField')

export function validateQuery(query) {
    const rejectPath = field => {
        if (isBinaryPath(field)) throw new TypeError('Queries cannot target internal binary reference paths')
    }
    const rejectOperand = value => {
        if (containsBinaryReference(value)) throw new TypeError('Persistent binary references are not queryable values')
    }
    const fieldCondition = (field, condition) => {
        rejectPath(field)
        if (isBinaryReference(condition)) { rejectOperand(condition); return }
        if (Array.isArray(condition)) { rejectOperand(condition); return }
        if (!condition || typeof condition !== 'object') return
        for (const [key, value] of Object.entries(condition)) {
            if (key === '$not') fieldCondition(field, value)
            else if (key === '$elemMatch') queryNode(value)
            else if (key === '$binary') rejectPath(`${field}.$binary`)
            else if (key.startsWith('$')) rejectOperand(value)
            else fieldCondition(`${field}.${key}`, value)
        }
    }
    const queryNode = value => {
        if (!value || typeof value !== 'object') return
        if (Array.isArray(value)) { for (const part of value) queryNode(part); return }
        if (isBinaryReference(value)) { rejectOperand(value); return }
        for (const [key, condition] of Object.entries(value)) {
            if (key === '$binary') rejectPath(key)
            else if (['$and', '$or', '$nor', '$not'].includes(key)) queryNode(condition)
            else if (key.startsWith('$')) rejectOperand(condition)
            else fieldCondition(key, condition)
        }
    }
    queryNode(query)
    return query
}

function containsSlice(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return false
    seen.add(value)
    if (Object.hasOwn(value, '$slice')) return true
    return Object.values(value).some(child => containsSlice(child, seen))
}

function containsBytes(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return false
    seen.add(value)
    if (Object.hasOwn(value, '$bytes')) return true
    return Object.values(value).some(child => containsBytes(child, seen))
}

const canonicalModifierPath = field => typeof field === 'string' &&
    /^[^.[\]]+(?:\[(?:0|[1-9]\d*)\])*(?:\.[^.[\]]+(?:\[(?:0|[1-9]\d*)\])*)*$/.test(field)

function normalizeBytesArguments(args, field) {
    if (!args || typeof args !== 'object' || Array.isArray(args) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(args)))
        throw new TypeError('$bytes query arguments must be an object')
    const supported = new Set(['position', 'length', 'type', 'encoding'])
    for (const key of Object.keys(args)) if (!supported.has(key))
        throw new TypeError(`Unsupported $bytes argument for field: ${field}: ${key}`)

    const position = Object.hasOwn(args, 'position') ? args.position : 0
    if (!Number.isSafeInteger(position) || position < 0)
        throw new TypeError(`Invalid $bytes position for field: ${field}`)

    const lengthProvided = Object.hasOwn(args, 'length')
    const length = lengthProvided ? args.length : undefined
    if (lengthProvided && (!Number.isSafeInteger(length) || length < 0))
        throw new TypeError(`Invalid $bytes length for field: ${field}`)

    const type = Object.hasOwn(args, 'type') ? args.type : 'Uint8Array'
    if (type !== 'ArrayBuffer' && type !== 'string' && !isSupportedTypedArray(type))
        throw new TypeError(`Unsupported $bytes output type for field: ${field}`)

    const encodingProvided = Object.hasOwn(args, 'encoding')
    if (type !== 'string' && encodingProvided)
        throw new TypeError(`$bytes encoding requires string output for field: ${field}`)
    const encoding = type === 'string'
        ? (encodingProvided ? args.encoding : 'utf8') : undefined
    if (type === 'string' && !['utf8', 'binary', 'base64', 'hex'].includes(encoding))
        throw new TypeError(`Unsupported $bytes string encoding for field: ${field}`)

    return {
        position,
        ...(lengthProvided ? { length } : {}),
        type,
        ...(type === 'string' ? { encoding } : {})
    }
}

/** Remove read-side slice modifiers before the Boolean query reaches planning. */
export function normalizeReadSliceQuery(query) {
    const slices = new Map()
    const bytes = new Map()
    const overlaps = (left, right) => left === right || left.startsWith(right + '.') || right.startsWith(left + '.')

    const addSlice = (field, args) => {
        if (!Array.isArray(args)) throw new TypeError('$slice query arguments must be an array')
        const key = path(field)
        if (!key) throw new TypeError('$slice query requires a field path')
        for (const [existing, previous] of slices) {
            if (existing === key) {
                if (!isEqualArray(previous, args)) throw new TypeError(`Conflicting $slice modifiers for field: ${key}`)
                return
            }
            if (existing.startsWith(key + '.') || key.startsWith(existing + '.'))
                throw new TypeError(`Overlapping $slice paths: ${existing} and ${key}`)
        }
        for (const existing of bytes.keys()) if (overlaps(existing, key))
            throw new TypeError(`Ambiguous $slice and $bytes modifiers: ${existing} and ${key}`)
        slices.set(key, args)
    }

    const addBytes = (field, args) => {
        if (!canonicalModifierPath(field)) throw new TypeError('$bytes query requires a valid field path')
        const key = path(field)
        if (!key || key.split('.').some(part => ['__proto__', 'constructor', 'prototype'].includes(part)))
            throw new TypeError('$bytes query requires a valid field path')
        const descriptor = normalizeBytesArguments(args, key)
        for (const [existing, previous] of bytes) {
            if (existing === key) {
                if (previous.position !== descriptor.position ||
                    Object.hasOwn(previous, 'length') !== Object.hasOwn(descriptor, 'length') ||
                    previous.length !== descriptor.length || previous.type !== descriptor.type ||
                    previous.encoding !== descriptor.encoding)
                    throw new TypeError(`Conflicting $bytes modifiers for field: ${key}`)
                return
            }
            if (overlaps(existing, key)) throw new TypeError(`Overlapping $bytes paths: ${existing} and ${key}`)
        }
        for (const existing of slices.keys()) if (overlaps(existing, key))
            throw new TypeError(`Ambiguous $slice and $bytes modifiers: ${existing} and ${key}`)
        bytes.set(key, descriptor)
    }

    const fieldCondition = (condition, field) => {
        if (condition === null || typeof condition !== 'object' || Array.isArray(condition) ||
            condition instanceof Date || condition instanceof RegExp)
            return { value: condition, removed: false }
        const keys = Object.keys(condition)
        if (!keys.length) return { value: condition, removed: false }
        const result = {}
        let removed = false
        for (const key of keys) {
            const value = condition[key]
            if (key === '$slice') {
                addSlice(field, value)
                removed = true
            } else if (key === '$bytes') {
                addBytes(field, value)
                removed = true
            } else if (!key.startsWith('$')) {
                const nested = fieldCondition(value, field ? `${field}.${key}` : key)
                removed ||= nested.removed
                if (nested.value !== omittedQueryField) result[key] = nested.value
            } else {
                if (containsBytes(value)) throw new TypeError(`$bytes is not supported inside query operator: ${key}`)
                result[key] = value
            }
        }
        return { value: removed && !Object.keys(result).length ? omittedQueryField : result, removed }
    }

    const normalize = value => {
        if (Array.isArray(value)) return value.map(part => normalize(part))
        if (value === null || typeof value !== 'object' || value instanceof Date || value instanceof RegExp)
            return value
        const result = {}
        for (const [key, condition] of Object.entries(value)) {
            if (key === '$and') result[key] = Array.isArray(condition) ? condition.map(normalize) : condition
            else if (key === '$or' || key === '$nor') {
                if (containsSlice(condition)) throw new TypeError('$slice is not supported inside $or or $nor')
                if (containsBytes(condition)) throw new TypeError('$bytes is not supported inside $or or $nor')
                result[key] = condition
            } else if (key === '$bytes') {
                throw new TypeError('$bytes modifier requires a field path')
            } else if (!key.startsWith('$')) {
                const normalized = fieldCondition(condition, key)
                if (normalized.value !== omittedQueryField) result[key] = normalized.value
            } else {
                if (containsBytes(condition)) throw new TypeError(`$bytes is not supported inside query operator: ${key}`)
                result[key] = condition
            }
        }
        return result
    }

    const normalized = normalize(query)
    return { query: slices.size || bytes.size ? normalized : query, slices, bytes }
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
    const rootRefs = plan.fields.filter(field => field.key === '_tree')
    const seedIndex = rootRefs.length ? this.readIndex('_tree') : undefined
    const scan = async function* (key, min, max) {
        const index = this.readIndex(key)
        if (!index) return
        await this.populateRoot(key)
        yield* index.scan(min, max)
    }.bind(this)
    const seedEntries = async function* () {
        if (seedIndex) for await (const entry of scan('_tree', plan.target, plan.target)) yield entry.uuid
    }
    let universe
    const all = async () => {
        if (universe) return universe
        universe = new Set()
        if (seedIndex) {
            for await (const entry of scan('_tree', plan.target, plan.target)) universe.add(entry.uuid)
        }
        return universe
    }
    const inScope = async uuid => {
        if (universe) return universe.has(uuid)
        if (!seedIndex) return false
        if (seedIndex.lookupResident(plan.target, uuid)) return true
        await this.populateRoot('_tree')
        return seedIndex.lookup(plan.target, uuid)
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
            for await (const entry of scan(source.key)) {
                present?.add(entry.uuid)
                if (!Object.is(previous, entry.value)) { previous = entry.value; accepted = queryData({ value: entry.value }, condition) }
                if (accepted) yield entry.uuid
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
                await this.populateRoot(source.key)
                const index = this.readIndex(source.key)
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
        if (node.kind === 'all') return seedEntries()
        return compoundStream(node)
    }
    const compoundStream = async function* (node) {
        if (node.kind === 'none') return
        if (node.kind === 'or') { for (const child of node.nodes) yield* stream(child) }
        else if (node.kind === 'not') { for await (const uuid of seedEntries()) if (!await contains(node.node, uuid)) yield uuid }
        else {
            const nodes = [...node.nodes].sort((a, b) => (a.estimate ?? Infinity) - (b.estimate ?? Infinity))
            if (!nodes.length) { yield* seedEntries(); return }
            for await (const uuid of stream(nodes[0])) {
                let matches = true
                for (let i = 1; i < nodes.length; i++) if (!await contains(nodes[i], uuid)) { matches = false; break }
                if (matches) yield uuid
            }
        }
    }
    try {
        const catalog = rootRefs.length === 1 ? rootRefs[0] : undefined
        const rootCount = catalog?.count
        // The field-path catalog contains every indexed object in this array.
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
            return !plan.fields.some(field => path(field.key).startsWith(prefix) ||
                path(key).startsWith(path(field.key) + '.'))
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
        // Reconstruct top-level groups from the unified field index.
        const groupCovered = groupKeys.length > 0 && !plan.mutating && !residual &&
            !this.pendingIndex.size && groupKeys.every(key =>
                key === 'uuid' || (!/[.\[\]]/.test(key) &&
                    plan.fields.some(field => field.key === key) &&
                    !plan.fields.some(field => path(field.key).startsWith(key + '.'))))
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
                    for await (const entry of scan(source.key)) {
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
