import { evaluate } from '@cocreate/evaluate'
import { applyUpdate, createUpdate, queryData, searchData, sortData, groupData, compileKey } from '@cocreate/utils'
import { getEvaluationPaths, indexValues, updateLeaf } from './leaves.js'
import { resolveValues } from '../../../evaluate.js'
import { mutationOutcomes, treeContexts } from './context.js'
import { applicationResponse, binaryReferences, cloneNormalizedBinaries, normalizeObjectBinaries, readObjectBinaries } from '../binary.js'
import validateIndexes from '../validators.js'

const methods = new Set(['create', 'read', 'update', 'delete'])
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function rejectValidation(errors) {
    if (!errors.length) return
    const error = new Error(errors.join(', '))
    error.validationErrors = errors
    if (errors.validationConflicts) error.validationConflicts = errors.validationConflicts
    throw error
}

async function validate(object, definitions, context) {
    const errors = await validateIndexes(object, definitions, context)
    rejectValidation(errors)
    return errors.affectedUniqueIndex
}

async function readObject(leaf, filter, payload) {
    if (filter?.evaluate === undefined) return leaf
    const object = structuredClone(leaf)
    const paths = getEvaluationPaths(leaf) ?? []
    if (paths.length) await resolveValues(object, paths, payload)
    if (filter?.evaluate !== undefined && await evaluate({ executeAST: filter.evaluate, node: object, payload }) !== true)
        return undefined
    return object
}

const validatingUpdates = new WeakMap()

async function validatedUpdate(object, input, global, origin, definitions, context) {
    const previous = validatingUpdates.get(object)
    let release
    const pending = new Promise(resolve => { release = resolve })
    validatingUpdates.set(object, pending)
    try {
        if (previous) await previous
        return await update(object, input, global, origin, definitions, context)
    } finally {
        if (validatingUpdates.get(object) === pending) validatingUpdates.delete(object)
        release()
    }
}

async function update(object, input, global = {}, origin, definitions, context) {
    const { uuid, $update, ...fields } = input
    const patch = { ...fields, ...global, ...$update }
    let generated
    let affectedUniqueIndex = false
    const result = await applyUpdate(object, patch, {
        apply: async (object, patch, reconciliation) => {
            if (definitions) {
                const candidate = structuredClone(object)
                if (createUpdate(candidate, structuredClone(patch)) === false) throw new Error('Invalid update')
                affectedUniqueIndex ||= await validate(candidate, definitions,
                    { ...context, candidateTimestamp: reconciliation?.timestamp })
            }
            const previous = object.updated
            const result = await updateLeaf(object, patch, origin, reconciliation, context?.binaryChanged)
            if (reconciliation?.timestamp === undefined && object.updated !== previous)
                generated = object.updated
            return result
        }
    })
    if (result.mutation) {
        if (generated) Object.assign(result.mutation, { updated: { ...generated } })
        result.mutation.uuid = object.uuid
    }
    result.affectedUniqueIndex = affectedUniqueIndex
    return result
}

function inputs(value, seed) {
    if (value === undefined) return []
    const result = Array.isArray(value) ? value : [value]
    if (seed === 'object') {
        const records = result.filter(item => typeof item !== 'string')
        if (records.some(item => !isRecord(item))) throw new TypeError(`${seed} must contain objects`)
        return records
    }
    if (result.some(item => !isRecord(item))) throw new TypeError(`${seed} must contain objects`)
    return result
}

function normalizeIncoming(values) {
    let binaries
    for (let index = 0; index < values.length; index++) {
        const value = values[index]
        const normalized = normalizeObjectBinaries(value)
        if (normalized !== value) {
            binaries ??= new Map()
            binaries.set(index, normalized)
        }
    }
    return binaries
}

function authorizeIncoming(value, binaries) {
    indexValues(value, '', undefined, binaries ?? false)
}

function identity(seed, value) {
    if (typeof value.uuid === 'string' && value.uuid) return { uuid: value.uuid }
    if (seed !== 'object' && typeof value.name === 'string' && value.name) return { query: { name: value.name } }
}

export async function retrieveIdentity(tree, seed, ref) {
    if (ref?.uuid) {
        const leaf = await tree.leaves.get(ref.uuid)
        if (leaf && tree.matchesSeed(seed, leaf)) return leaf
    } else if (ref?.query) {
        for (const leaf of tree.residentLeaves(seed))
            if (leaf.name === ref.query.name && tree.matchesSeed(seed, leaf)) return leaf
    }
}

/** Default stateless execution path, called as tree.execute(payload). */
export default async function execute(request = {}, payload = request, readOrigins, primary, executionContext = {}) {
    const tree = treeContexts.get(this)
    const definitions = this.indexDefinitions
    const participant = executionContext?.participant
    const hasRequestParticipant = request.serverId != null || request.workerId != null
    const origin = { serverId: hasRequestParticipant ? request.serverId : participant?.serverId,
        workerId: hasRequestParticipant ? request.workerId : participant?.workerId,
        by: request.by ?? request.userId ?? request.clientId ?? request.serverId }
    const participantFieldMatches = (key, normalize = value => value) => request[key] == null ||
        participant?.[key] == null || normalize(request[key]) === normalize(participant[key])
    const participantComplete = (participant?.serverId == null || request.serverId != null) &&
        (participant?.workerId == null || request.workerId != null)
    const incoming = hasRequestParticipant && (!participantComplete ||
        !participantFieldMatches('serverId', String) ||
        !participantFieldMatches('workerId', value => Number(value)))
    let pagination, project
    const response = { ...request }
    delete response.awareness
    const [seed, operation] = String(request.execute ?? '').split('.')
    const activity = tree.operation()
    const output = []
    const outcomes = []
    let affectedUniqueIndex = false
    const rememberRead = readOrigins ? (object, source) => readOrigins.set(object, { source, primary }) : undefined
    if (seed) response[seed] = output
    if (operation === 'update') response.$update = []
    const result = (success, error) => {
        if (pagination) response.filter = {
            ...request.filter,
            startingIndex: pagination.start,
            index: pagination.start + output.length,
            limit: pagination.limit,
            count: pagination.count
        }
        response.success = success
        if (error) {
            response.error = error.validationErrors ?? [error.message]
            if (error.validationConflicts)
                Object.defineProperty(outcomes, 'validationConflicts', { value: error.validationConflicts })
        }
        mutationOutcomes.set(response, outcomes)
        return response
    }

    try {
        if (!seed || !methods.has(operation)) throw new Error(`Unsupported CRUD operation: ${request.execute}`)
        const filter = request.filter?.isFilter === false ? undefined : request.filter
        if (filter?.evaluate !== undefined && operation !== 'read')
            throw new Error('Filter evaluation is only supported for reads')
        if (filter?.key != null) {
            if (operation !== 'read') throw new Error('Key projection is only supported for reads')
            project = compileKey(filter.key)
        }
        if (filter?.group != null) groupData([], filter.group)
        const replay = operation === 'update' && Array.isArray(request.$update)
        const input = replay ? request.$update : request[seed]
        let global = replay ? undefined : request.$update
        if (replay && (filter || request.upsert || input.some(value => !isRecord(value) || typeof value.uuid !== 'string' || !value.uuid)))
            throw new Error('Mutation replay requires UUIDs without filters or upsert')
        let residentChecked = false
        if (operation === 'read' && !filter && isRecord(input)) {
            const ref = identity(seed, input)
            residentChecked = Boolean(ref?.query)
            const leaf = await retrieveIdentity(tree, seed, ref)
            if (leaf) {
                const object = await readObject(leaf, filter, payload)
                if (object) {
                    const selected = project ? project(object) : object
                    output.push(selected)
                    rememberRead?.(selected, leaf)
                }
                return result(true)
            }
            if (ref?.uuid) return result(true)
        }
        const values = inputs(input, seed)
        let incomingBinaries
        let globalBinaries
        if (!replay && operation === 'update') {
            incomingBinaries = normalizeIncoming(values)
            for (let index = 0; index < values.length; index++)
                authorizeIncoming(values[index], incomingBinaries?.get(index))
            const binaryInputs = incomingBinaries && [...incomingBinaries]
                .filter(([, binaries]) => binaries.binaries.length)
            if (binaryInputs?.length && (request.upsert ? values.length !== 1 :
                binaryInputs.some(([index]) => typeof values[index]?.uuid !== 'string')))
                throw new Error('Binary replacement is not supported')
            if (isRecord(global)) {
                const normalized = normalizeObjectBinaries(global)
                if (normalized !== global) {
                    global = normalized.object
                    globalBinaries = normalized
                }
                authorizeIncoming(global, globalBinaries)
            }
        }
        if (operation === 'create' && filter) throw new Error('Filters are not supported for create')
        if (seed === 'object' && operation === 'update' && !values.length && !global)
            return result(true)

        if (operation === 'create') {
            incomingBinaries = normalizeIncoming(values)
            const supplied = new Set()
            for (const value of values) {
                if (value.uuid) {
                    if (supplied.has(value.uuid)) throw new Error('duplicate UUID')
                    supplied.add(value.uuid)
                }
            }
            if (!values.length) {
                tree.getPrimaryBranch(request)
                return result(true)
            }
            if (definitions) {
                const errors = []
                const conflicts = []
                for (const value of values) {
                    const validationErrors = await validateIndexes(value, definitions, { tree: this, isUnique: tree.isUnique,
                        request, operation, origin, incoming, participant, pendingOrigin: tree.pendingOrigin,
                        runLocalOnly: executionContext?.runLocalOnly })
                    errors.push(...validationErrors)
                    conflicts.push(...(validationErrors.validationConflicts ?? []))
                    affectedUniqueIndex ||= validationErrors.affectedUniqueIndex === true
                }
                if (conflicts.length) Object.defineProperty(errors, 'validationConflicts', { value: conflicts })
                rejectValidation(errors)
            }
            const leaves = await tree.createLeaves(seed, values, origin, incomingBinaries, supplied)
            for (let index = 0; index < leaves.length; index++) {
                const leaf = leaves[index]
                output.push(applicationResponse(leaf, incomingBinaries?.get(index)))
                outcomes.push({ operation: 'create', record: leaf })
            }
            return result(true)
        }

        if (!filter && !values.length) {
            if (operation === 'update' && !request.upsert && request[seed] === undefined)
                throw new Error(`${seed}.update requires identity or filter`)
            return result(true)
        }
        const refs = []
        for (const value of values) {
            const ref = identity(seed, value)
            if (ref) refs.push({ value, ref })
        }
        const directUuidOnly = refs.length > 0 && refs.every(item => Boolean(item.ref.uuid))
        const scope = directUuidOnly ? undefined : tree.getPrimaryBranch(request, false)
        const filterQuery = filter?.query ?? {}
        const start = filter?.startingIndex ?? filter?.index ?? 0
        const requestedLimit = filter?.limit ?? 50
        if (filter && (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(requestedLimit) || requestedLimit < 0)) throw new Error('invalid pagination')
        const limit = filter ? (requestedLimit === 0 ? Infinity : requestedLimit) : Infinity
        if (filter) pagination = { start, limit: requestedLimit, count: 0 }
        if (scope?.missing) return result(true)
        if (operation === 'read' && filter?.evaluate !== undefined) {
            const selected = []
            const originals = new Map()
            const nativeFilter = { ...filter, evaluate: undefined, sort: [], group: undefined, index: 0, startingIndex: 0, limit: 0 }
            const visit = async leaf => {
                if (originals.has(leaf.uuid)) return
                originals.set(leaf.uuid, leaf)
                const object = await readObject(leaf, filter, payload)
                if (object) {
                    rememberRead?.(object, leaf)
                    selected.push({ object, leaf })
                }
            }
            if (refs.length) {
                for (const { ref } of refs)
                    await find(tree, { seed, request, scope, uuid: ref.uuid, query: filterQuery, activity,
                        predicates: [...(ref.query ? [ref.query] : []), filterQuery], filter: nativeFilter, visit })
            } else await find(tree, { seed, request, scope, query: filterQuery, activity, filter: nativeFilter, visit })
            let objects = selected.map(item => item.object)
            if (filter.sort?.length) sortData(objects, [...filter.sort, { key: 'uuid', direction: 'asc' }])
            if (filter.group != null) objects = groupData(objects, filter.group)
            pagination.count = objects.length
            for (const object of objects.slice(start, start + limit)) {
                const selected = project ? project(object) : object
                output.push(selected)
                rememberRead?.(selected, readOrigins?.get(object)?.source ?? object)
            }
            return result(true)
        }
        if (operation === 'read' && filter && !refs.length) {
            if (requestedLimit === 0 && start === 0 && !Object.keys(filterQuery).length &&
                !filter.sort?.length && filter.group == null && filter.search == null && filter.key == null) {
                await find(tree, { seed, request, scope, query: filterQuery, filter, activity, visit: leaf => {
                    output.push(leaf)
                    rememberRead?.(leaf, leaf)
                } })
                pagination.count = output.length
                return result(true)
            }
            const plan = await tree.planner(scope, filterQuery, filter)
            plan.mutating = !request.execute.endsWith('.read')
            plan.countMatches = true
            let matched = 0
            // The query iterator already filters, deduplicates and paginates.
            for await (const leaf of tree.getLeaves(plan, activity)) {
                matched++
                if (output.length >= limit) continue
                const object = await readObject(leaf, filter, payload)
                const selected = project ? project(object) : object
                output.push(selected)
                rememberRead?.(selected, leaf)
            }
            pagination.count = Math.max(matched, plan.count ?? plan.matched ?? 0)
            return result(true)
        }
        const seen = new Set()
        let matched = 0
        let skipped = 0
        let returned = 0
        let stopped = false
        const operate = async (leaf, input, paginated = false) => {
            if (seen.has(leaf.uuid)) return
            seen.add(leaf.uuid)
            matched++
            if (stopped) return
            if (!paginated && skipped++ < start) return

            switch (operation) {
                case 'read':
                    {
                        const object = await readObject(leaf, filter, payload)
                        const selected = project ? project(object) : object
                        output.push(selected)
                        rememberRead?.(selected, leaf)
                    }
                    break
                case 'update': {
                    let leafInput = input
                    let leafBinaries = incomingBinaries?.get(values.indexOf(input))
                    if (leafBinaries?.binaries.length && paginated) {
                        leafBinaries = cloneNormalizedBinaries(leafBinaries)
                        leafInput = leafBinaries.object
                    }
                    const leafGlobalBinaries = globalBinaries?.binaries.length
                        ? cloneNormalizedBinaries(globalBinaries) : undefined
                    const leafGlobal = leafGlobalBinaries?.object ?? global
                    let acceptedBinaries
                    if (leafBinaries?.binaries.length || leafGlobalBinaries?.binaries.length) {
                        const binaryInputs = []
                        if (leafBinaries?.binaries.length) binaryInputs.push(leafBinaries)
                        if (leafGlobalBinaries?.binaries.length) binaryInputs.push(leafGlobalBinaries)
                        const { uuid, $update, ...fields } = leafInput
                        const references = binaryReferences({ ...fields, ...leafGlobal, ...$update })
                        acceptedBinaries = binaryInputs.map(normalized => ({ ...normalized,
                            binaries: normalized.binaries.filter(resource => references?.has(resource.uuid))
                        })).filter(normalized => normalized.binaries.length)
                    }
                    if (acceptedBinaries) for (const normalized of acceptedBinaries) await tree.acceptBinaries(normalized)
                    const binaryChanged = Boolean(acceptedBinaries?.length)
                    const updated = definitions
                        ? await validatedUpdate(leaf, leafInput, leafGlobal, origin, definitions, { tree: this,
                            isUnique: tree.isUnique, request, operation, previous: leaf, binaryChanged, incoming,
                            participant, pendingOrigin: tree.pendingOrigin, runLocalOnly: executionContext?.runLocalOnly })
                        : await update(leaf, leafInput, leafGlobal, origin, undefined, { binaryChanged })
                    affectedUniqueIndex ||= updated.affectedUniqueIndex === true
                    const changed = updated.mutation && (Object.hasOwn(updated.mutation, 'updated') ||
                        Object.hasOwn(updated.mutation, 'updated.on'))
                    outcomes.push(changed
                        ? { operation: 'update', mutation: updated.mutation }
                        : { operation: 'unchanged', uuid: leaf.uuid })
                    const available = acceptedBinaries?.flatMap(value => value.binaries)
                    if (updated.mutation) {
                        const mutationReferences = binaryReferences(updated.mutation)
                        if (mutationReferences?.size) {
                            const mutationObject = structuredClone(updated.mutation)
                            const normalized = readObjectBinaries(mutationObject, this.persistence, {
                                organizationId: this.organizationId ?? this.uuid, seeds: this.seeds
                            }, mutationObject, available, mutationReferences)
                            response.$update.push(applicationResponse(mutationObject, await normalized, true))
                        } else response.$update.push(updated.mutation)
                    }
                    const references = binaryReferences(updated.object)
                    if (references?.size) {
                        const responseObject = structuredClone(updated.object)
                        const normalized = readObjectBinaries(responseObject, this.persistence, {
                            organizationId: this.organizationId ?? this.uuid, seeds: this.seeds
                        }, responseObject, available, references)
                        output.push(applicationResponse(responseObject, await normalized, true))
                    } else output.push(updated.object)
                    break
                }
                case 'delete': {
                    await tree.removeLeaf(leaf.uuid, origin)
                    output.push(leaf)
                    outcomes.push({ operation: 'delete', uuid: leaf.uuid, record: leaf })
                    break
                }
            }
            returned++
            if (returned >= limit) stopped = true
        }

        if (refs.length && (filter?.sort?.length || filter?.group != null)) {
            const candidates = new Map()
            for (const { ref, value } of refs) {
                await find(tree, {
                    seed, request, scope, uuid: ref.uuid, query: filterQuery, activity,
                    predicates: [...(ref.query ? [ref.query] : []), filterQuery],
                    filter: { ...filter, index: 0, startingIndex: 0, limit: 0, sort: [], group: undefined },
                    visit: leaf => { if (!candidates.has(leaf.uuid)) candidates.set(leaf.uuid, { leaf, input: value }) }
                })
            }
            let leaves = [...candidates.values()].map(item => item.leaf)
            if (filter.sort?.length) sortData(leaves, [...filter.sort, { key: 'uuid', direction: 'asc' }])
            if (filter.group != null) leaves = groupData(leaves, filter.group)
            for (const leaf of leaves) await operate(leaf, candidates.get(leaf.uuid).input)
        } else if (refs.length) {
            for (const { ref, value } of refs) {
                await find(tree, {
                    seed, request, scope, uuid: ref.uuid, query: filterQuery, activity,
                    predicates: [...(ref.query ? [ref.query] : []), ...(filter ? [filterQuery] : [])],
                    filter: { ...filter, index: 0, startingIndex: 0, limit: 0 },
                    residentChecked,
                    visit: leaf => operate(leaf, value), stop: () => stopped && !filter
                })
                if (stopped && !filter) break
            }
        } else if (filter) {
            const found = await find(tree, {
                seed, request, scope, query: filterQuery, filter, activity,
                visit: leaf => operate(leaf, values[0] ?? {}, true), countMatches: true
            })
            matched = Math.max(matched, found)
        }
        if (pagination) pagination.count = matched

        if (operation === 'update' && matched === 0 && request.upsert && values.length === 1) {
            const value = values[0]
            const existing = value.uuid && tree.referenceLeaf(value.uuid)
            if (existing) {
                if (!tree.matchesSeed(seed, existing) || filter) throw new Error('Leaf UUID already exists')
                await operate(existing, value)
            } else {
                const { uuid, $update, ...fields } = value
                const candidate = uuid === undefined ? {} : { uuid }
                const leafGlobalBinaries = globalBinaries?.binaries.length
                    ? cloneNormalizedBinaries(globalBinaries) : undefined
                const leafGlobal = leafGlobalBinaries?.object ?? global
                if (createUpdate(candidate, structuredClone({ ...fields, ...leafGlobal, ...$update })) === false)
                    throw new Error('Invalid update')
                if (uuid !== undefined) candidate.uuid = uuid
                if (definitions) affectedUniqueIndex ||= await validate(candidate, definitions, { tree: this,
                    isUnique: tree.isUnique, request, operation: 'create', origin, incoming, participant,
                    pendingOrigin: tree.pendingOrigin, runLocalOnly: executionContext?.runLocalOnly })
                const binaries = incomingBinaries?.get(0)
                const binaryInputs = [binaries, leafGlobalBinaries].filter(value => value?.binaries.length)
                let candidateBinaries = false
                if (binaryInputs.length) {
                    const references = binaryReferences(candidate)
                    const descriptors = binaryInputs.flatMap(value =>
                        value.binaries.filter(resource => references?.has(resource.uuid)))
                    if (descriptors.length) candidateBinaries = { object: candidate, binaries: descriptors }
                }
                const created = await tree.createLeaf(seed, candidate, origin, undefined, undefined, candidateBinaries)
                output.push(applicationResponse(created, candidateBinaries || incomingBinaries?.get(0)))
                outcomes.push({ operation: 'upsert-create', record: created })
            }
        } else if (operation === 'update' && matched === 0 && !filter) {
            throw new Error(refs.length ? `${seed} not found` : `${seed}.update requires identity or filter`)
        }
        return result(true)
    } catch (error) {
        return result(false, error)
    } finally {
        try {
            if ((request.awaitIndex === true || affectedUniqueIndex) && operation !== 'read' && response.success) {
                await Promise.all(output.map(leaf => tree.awaitIndex(leaf)))
            }
        } catch (error) {
            response.success = false
            response.error = [error.message]
        } finally { await activity.release() }
    }

}

/** UUID requests stay direct; planned queries arrive fully selected and paginated. */
export async function find(tree, { seed, request, scope, uuid, query = {}, predicates, filter = { limit: 0 }, activity, visit, stop = () => false, countMatches = false, residentChecked = false }) {
    if (uuid) {
        const leaf = await retrieveIdentity(tree, seed, { uuid })
        if (!leaf) return 0
        for (const predicate of predicates ?? [query]) if (!queryData(leaf, predicate)) return 0
        if (!searchData(leaf, filter.search)) return 0
        await visit(leaf)
        return 1
    }
    if (!scope || scope.missing) return 0
    const predicate = predicates?.length ? { $and: predicates } : query
    const exactName = seed !== 'object' && !request.filter && predicates?.length === 1 &&
        Object.keys(predicates[0]).length === 1 && typeof predicates[0].name === 'string'
    const seen = new Set()
    if (!residentChecked && request.execute.endsWith('.read') && (!request.filter ||
        filter.limit === 0 && !(filter.startingIndex ?? filter.index ?? 0) &&
        !Object.keys(predicate).length && filter.search == null && filter.key == null) &&
        !filter.sort?.length && filter.group == null && filter.evaluate === undefined) {
        for (const leaf of tree.residentLeaves(seed)) {
            if (!queryData(leaf, predicate) || !searchData(leaf, filter.search)) continue
            seen.add(leaf.uuid)
            await visit(leaf)
            if (exactName || stop()) return seen.size
        }
    }
    const plan = await tree.planner(scope, predicate, filter)
    plan.mutating = !request.execute.endsWith('.read')
    plan.countMatches = countMatches
    for await (const leaf of tree.getLeaves(plan, activity)) {
        if (seen.has(leaf.uuid)) continue
        await visit(leaf)
        if (stop()) break
    }
    return plan.count ?? plan.matched ?? 0
}
