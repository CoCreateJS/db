export function positionRead(filter, operation) {
    if (filter?.isFilter === false || filter?.position === undefined) return
    if (operation !== 'read') throw new Error('Position queries are only supported for reads')
    const position = filter.position
    if (!position || typeof position !== 'object' || (Object.getPrototypeOf(position) !== Object.prototype && Object.getPrototypeOf(position) !== null))
        throw new TypeError('filter.position must be an object')
    return Object.fromEntries(Object.keys(position).map(uuid => [uuid, null]))
}

export function positionResponse(response, seed, filter, position) {
    if (!response.success) return response
    const start = response.filter?.startingIndex ?? filter.startingIndex ?? filter.index ?? 0
    const leaves = response[seed]
    for (let i = 0; i < leaves.length; i++) {
        const uuid = leaves[i].uuid
        if (Object.hasOwn(position, uuid)) position[uuid] = start + i
    }
    return { ...response, [seed]: position, awareness: [],
        filter: { ...filter, ...response.filter, position, startingIndex: start, index: start } }
}
