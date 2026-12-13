const fileKinds = new Set(['file', 'leaf', 'branch', 'root', 'roots'])
const operations = new Set(['read', 'write', 'delete', 'has', 'list', 'clear', 'cancel', 'harvest'])

function validateShape({ operation, kind, uuid } = {}) {
    if (!operations.has(operation)) throw new Error(`Unsupported disk operation: ${operation}`)

    const directoryOperation = operation === 'list' || operation === 'clear'
    const expectedKind = directoryOperation ? 'directory' : 'file'
    if (directoryOperation ? kind !== expectedKind : !fileKinds.has(kind)) throw new Error(`Disk ${operation} requires kind "${expectedKind}"`)
    if (!directoryOperation && kind !== 'file' && kind !== 'roots' && (typeof uuid !== 'string' || !uuid))
        throw new TypeError(`Disk ${kind} requires uuid`)
    return { directoryOperation, kind }
}

/** Validate and resolve the canonical relative persistence path. */
export function persistencePath(request) {
    const { operation, kind, uuid, organizationId, primary, path } = request
    const { directoryOperation } = validateShape(request)
    if (operation === 'clear') return undefined
    if (directoryOperation || kind === 'file') return relativePath(path, operation === 'list')
    const organization = organizationId === undefined ? '' : `${encodeComponent(organizationId)}/`
    if (kind === 'roots') return `${organization}roots.json`
    if (typeof primary !== 'string' || !primary) throw new TypeError('Disk root, branch and leaf requests require primary')
    const owner = `${organization}${encodeComponent(primary)}/`
    if (kind === 'root') {
        if (uuid !== primary) throw new Error('Root uuid must equal primary')
        return `${owner}root.json`
    }
    if (kind === 'branch' && uuid === primary) throw new Error('Use root kind for the primary resource')
    const id = kind === 'leaf' ? encodeUuid(uuid) : encodeComponent(uuid)
    return `${owner}${kind}/${id}.json`
}

const encodeComponent = value => encodeURIComponent(value).replaceAll('.', '%2E')
const encodeUuid = value => typeof Buffer === 'function' ? Buffer.from(value).toString('hex') : Array.from(new TextEncoder().encode(value), byte => byte.toString(16).padStart(2, '0')).join('')

/** Validate the shared relative-path contract without allocating path segments. */
export function relativePath(value, allowEmpty = false) {
    if (allowEmpty && value === undefined) return ''
    if (typeof value !== 'string' || !value || /^[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) throw new Error('Disk path must be a non-empty relative path')
    if (value.includes('\\') || /(^|\/)\.{1,2}(?:\/|$)/.test(value)) throw new Error('Disk path must stay inside its configured directory')
    return value
}

/** Split a validated relative path for APIs that accept path components. */
export function pathSegments(value) { return relativePath(value).split('/').filter(Boolean) }

export const isMissingDiskError = error => error?.code === 'ENOENT' || error?.name === 'NotFoundError'

