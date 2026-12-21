import { coordinates, geoRadiusBounds } from '@cocreate/utils'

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

function geoCandidate(key, condition, fields) {
    const geo = condition?.$geoWithin
    if (!geo || typeof geo !== 'object') return
    let bounds
    if (Object.hasOwn(geo, '$radius')) {
        const radius = geo.$radius
        bounds = radius && geoRadiusBounds(radius.center, radius.radiusKm)
    } else if (Object.hasOwn(geo, '$box') && Array.isArray(geo.$box) && geo.$box.length === 2) {
        const southwest = coordinates(geo.$box[0]), northeast = coordinates(geo.$box[1])
        if (southwest && northeast && southwest.latitude <= northeast.latitude) {
            const longitude = southwest.longitude <= northeast.longitude
                ? [{ west: southwest.longitude, east: northeast.longitude }]
                : [{ west: southwest.longitude, east: 180 }, { west: -180, east: northeast.longitude }]
            bounds = longitude.map(range => ({ south: southwest.latitude, north: northeast.latitude, ...range }))
        }
    }
    if (!bounds?.length) return

    // Numeric coordinate bounds are necessary conditions for a geo match; the
    // exact shared predicate remains residual and verifies every candidate.
    const numericField = (fieldPath, minimum, maximum) => {
        const sources = (fields.exact.get(path(fieldPath)) ?? []).filter(field => field.type === 'number')
        if (!sources.length) return
        const range = { $gte: minimum, $lte: maximum }
        return { kind: 'field', key: path(fieldPath), condition: range, sources,
            estimate: sources.reduce((sum, field) => sum + (field.count ?? Infinity), 0) / 16 }
    }
    const latitudePaths = [`${key}.latitude`, `${key}.lat`, `${key}.coordinates.1`, `${key}.1`]
    const longitudePaths = [`${key}.longitude`, `${key}.lng`, `${key}.lon`, `${key}.coordinates.0`, `${key}.0`]
    const alternatives = []
    for (const latitudePath of latitudePaths) for (const longitudePath of longitudePaths) {
        for (const bound of bounds) {
            const latitude = numericField(latitudePath, bound.south, bound.north)
            const longitude = numericField(longitudePath, bound.west, bound.east)
            if (latitude && longitude) alternatives.push(every([latitude, longitude]))
            else if (latitude || longitude) alternatives.push(latitude ?? longitude)
        }
    }
    return alternatives.length ? { kind: 'or', nodes: alternatives, estimate: alternatives.reduce((sum, node) => sum + (node.estimate ?? Infinity), 0) } : undefined
}

// A bounded L1/L2/L-infinity distance implies a bound on each component.
// Keep the exact predicate residual; select at most four inexpensive columns.
function vectorCandidate(key, condition, fields) {
    const distance = condition?.$distance
    if (!distance || typeof distance !== 'object') return
    const { center, metric = 'euclidean' } = distance
    if (!['euclidean', 'manhattan', 'chebyshev'].includes(metric) ||
        !Array.isArray(center) || !center.length) return
    for (let i = 0; i < center.length; i++) if (!Number.isFinite(center[i])) return
    const upper = ['$eq', '$lt', '$lte'].filter(op => Object.hasOwn(distance, op)).map(op => distance[op])
    if (!upper.length || upper.some(value => !Number.isFinite(value) || value < 0)) return
    const radius = Math.min(...upper)
    // Squared subnormal differences can round down in the shared L2 metric.
    if (metric === 'euclidean' && radius < 1e-150) return
    const candidates = []
    for (let i = 0; i < center.length; i++) {
        const keyPath = path(`${key}.${i}`)
        const sources = (fields.exact.get(keyPath) ?? []).filter(field => field.type === 'number')
        if (!sources.length) continue
        // Expand outward to account for floating-point subtraction and rounding.
        const padding = Math.max(Math.abs(center[i]), radius) * Number.EPSILON * 8 + Number.MIN_VALUE
        const min = center[i] - radius - padding, max = center[i] + radius + padding
        if (!Number.isFinite(min) || !Number.isFinite(max)) continue
        const estimate = sources.reduce((sum, field) => {
            const span = field.max - field.min
            const fraction = Number.isFinite(span) && span > 0
                ? Math.min(1, (max - min) / span) : 1
            return sum + (field.count ?? Infinity) * Math.max(fraction, Number.EPSILON)
        }, 0)
        candidates.push({ kind: 'field', key: keyPath, condition: { $gte: min, $lte: max }, sources, estimate })
    }
    candidates.sort((a, b) => a.estimate - b.estimate)
    return candidates.length ? every(candidates.slice(0, 4)) : undefined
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
        if (!indexedCondition(condition)) {
            if (condition && typeof condition === 'object' && Object.hasOwn(condition, '$geoWithin')) {
                const candidate = geoCandidate(key, condition, fields)
                return candidate ? every([{ kind: 'residual' }, candidate]) : { kind: 'residual' }
            }
            const candidate = vectorCandidate(key, condition, fields)
            return candidate ? every([{ kind: 'residual' }, candidate]) : { kind: 'residual' }
        }
        const fieldPath = path(key)
        for (let dot = fieldPath.lastIndexOf('.'); dot !== -1; dot = fieldPath.lastIndexOf('.', dot - 1)) {
            if (fields.exact.get(fieldPath.slice(0, dot))?.some(field => field.type === 'object'))
                return { kind: 'residual' }
            if (dot === 0) break
        }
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
    const sort = (filter.sort ?? []).filter(item => item?.key).map(({ key, direction, near, metric, similarity }) => {
        if (typeof key !== 'string') throw new TypeError('Sort keys must be strings')
        return { key, ...(direction !== undefined ? { direction: direction === 'desc' ? 'desc' : 'asc' } : {}), ...(near !== undefined ? { near, ...(metric !== undefined ? { metric } : {}), ...(similarity !== undefined ? { similarity } : {}) } : {}) }
    })
    const fields = branch?.fields ?? []
    return {
        kind: 'query', target: branch?.target, primary: branch?.parent?.uuid, fields,
        expression: !branch || branch.missing ? { kind: 'none' } : expression(query, fieldLookup(fields)),
        query, sort, start, limit: limit || Infinity, search: filter.search, group: filter.group
    }
}
