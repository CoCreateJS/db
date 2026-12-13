import { randomUUID } from 'node:crypto'

export const revision = Symbol.for('cocreate.db.resourceRevision')
const runtime = randomUUID()
let sequence = 0

/** Runtime-unique revision without retaining a resource registry. */
export function touchRevision(resource) {
    const value = `${runtime}:${++sequence}`
    if (Object.hasOwn(resource, revision)) resource[revision] = value
    else Object.defineProperty(resource, revision, { value, writable: true })
    return value
}
