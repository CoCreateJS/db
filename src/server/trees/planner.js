const path = key => key.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean).join('.')
const scalar = value => value === null || value === undefined || ['string', 'number', 'boolean'].includes(typeof value)
const operators = new Set(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists', '$type', '$not', '$includes', '$regex', '$options', '$mod'])
const every = nodes => nodes.length ? { kind: 'and', nodes, estimate: Math.min(...nodes.map(node => node.estimate ?? Infinity)) } : { kind: 'all' }

function indexedCondition(value) {
    if (scalar(value)) return true
    if (Array.isArray(value)) return value.length === 0
    if (!value || typeof value !== 'object') return false
    const keys = Object.keys(value)
    return keys.every(key => operators.has(key) && (key !== '$not' || indexedCondition(value[key])))
}

function fieldLookup(fields) {
    const exact = new Map()
    const containers = new Set()
    const arrayMembers = new Map()
    for (const field of fields) {
        const key = path(field.key)
        if (!exact.has(key)) exact.set(key, [])
        exact.get(key).push(field)
        const dot = key.lastIndexOf('.')
        const parent = key.slice(0, dot)
        if (dot > 0 && /^\d+$/.test(key.slice(dot + 1))) {
            if (!arrayMembers.has(parent)) arrayMembers.set(parent, [])
            arrayMembers.get(parent).push(field)
        }
        for (let dot = key.indexOf('.'); dot !== -1; dot = key.indexOf('.', dot + 1))
            containers.add(key.slice(0, dot))
    }
    return { exact, containers, arrayMembers }
}

function expression(query, fields) {
    if (query == null) return { kind: 'all' }
    if (Array.isArray(query)) return every(query.map(part => expression(part, fields)))
    if (typeof query !== 'object') return { kind: 'none' }
    return every(Object.entries(query).map(([key, condition]) => {
        if (['$and', '$or', '$nor'].includes(key)) {
            if (!Array.isArray(condition)) return { kind: 'none' }
            const nodes = condition.map(part => expression(part, fields))
            if (key === '$and') return every(nodes)
            const union = { kind: 'or', nodes }
            return key === '$nor' ? { kind: 'not', node: union } : union
        }
        if (key === '$where') return { kind: 'residual' }
        if (key.startsWith('$')) return { kind: 'none' }
        if (!indexedCondition(condition)) return { kind: 'residual' }
        const fieldPath = path(key)
        const members = condition && !Array.isArray(condition) && Object.hasOwn(condition, '$in')
            ? fields.arrayMembers.get(fieldPath) ?? [] : []
        if (fields.containers.has(fieldPath) && !members.length) return { kind: 'residual' }
        const sources = [...(fields.exact.get(fieldPath) ?? []), ...members]
        const count = sources.reduce((sum, field) => sum + (field.count ?? Infinity), 0)
        const estimate = !scalar(condition) ? count : count / (typeof condition === 'boolean' ? 2 : 16)
        return { kind: 'field', key: fieldPath, condition, sources, estimate }
    }))
}

/** Pure query planning. Index I/O and leaf hydration belong to getLeaves(plan). */
export default function planner(branch, query = {}, filter = { limit: 0 }) {
    const start = filter.startingIndex ?? filter.index ?? 0
    const limit = filter.limit ?? 50
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 0)
        throw new Error('invalid pagination')
    if (filter.sort !== undefined && !Array.isArray(filter.sort)) throw new TypeError('filter.sort must be an array')
    const sort = (filter.sort ?? []).filter(item => item?.key).map(({ key, direction }) => {
        if (typeof key !== 'string') throw new TypeError('Sort keys must be strings')
        return { key, direction: direction === 'desc' ? 'desc' : 'asc' }
    })
    const fields = branch?.fields ?? []
    return {
        kind: 'query', target: branch?.target, primary: branch?.parent?.uuid, fields,
        expression: !branch || branch.missing ? { kind: 'none' } : expression(query, fieldLookup(fields)),
        query, sort, start, limit: limit || Infinity, search: filter.search
    }
}
