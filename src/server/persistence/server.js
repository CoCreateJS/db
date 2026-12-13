import { createLeafLogs } from './log.js'
import { access, open, link, mkdir, opendir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createStorage, persistencePath } from './core.js'
import { createPersistence } from './bucket-stage.js'
import { createBucketTarget } from './bucket.js'

export { createStorage } from './core.js'
export { createPersistence } from './bucket-stage.js'
export { createBucketTarget } from './bucket.js'

let temporaryId = 0

/** Initialize Disk. Optional `onIO` receives start/complete events for filesystem calls; observer errors are ignored. */
export async function init(options = {}) {
    const root = resolve(options.directory ?? resolve(homedir(), '.cocreate', 'db'))
    const onIO = typeof options.onIO === 'function' ? options.onIO : undefined
    const emitIO = event => { try { onIO?.(event) } catch {} }
    const bucketOptions = options.bucket ?? options.buckets ?? options.bucketTargets
    const mirrorsToBucket = bucketOptions !== undefined && bucketOptions !== false
    let persistence
    await mkdir(root, { recursive: true })
    const directories = new Map([[root, true]])

    function ensureDirectory(path) {
        let pending = directories.get(path)
        if (pending === true) return
        if (!pending) {
            pending = mkdir(path, { recursive: true })
            directories.set(path, pending)
            pending.then(() => {
                if (directories.get(path) === pending) directories.set(path, true)
            }, () => {
                if (directories.get(path) === pending) directories.delete(path)
            })
        }
        return pending
    }

    async function performDisk(request, path) {
        const { operation, data } = request
        if (operation === 'clear') {
            await rm(root, { recursive: true, force: true })
            await mkdir(root, { recursive: true })
            directories.clear()
            directories.set(root, true)
            return true
        }

        if (operation === 'list') {
            const directory = path ?? root
            try { return await readdir(directory) }
            catch (error) { if (error.code === 'ENOENT') return []; throw error }
        }

        const file = path
        if (operation === 'read') return await readFile(file, request.bytes ? undefined : 'utf8')
        if (operation === 'write') {
            const directory = ensureDirectory(dirname(file))
            if (directory) await directory
            const temporary = `${file}.${process.pid}.${temporaryId++}.tmp`
            let renamed = false
            try {
                await writeFile(temporary, data)
                await rename(temporary, file)
                renamed = true
            } finally {
                if (!renamed) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
            }
            return true
        }
        if (operation === 'delete') {
            await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
            return true
        }
        try { await access(file); return true }
        catch (error) { if (error.code === 'ENOENT') return false; throw error }
    }

    const accessLocal = mirrorsToBucket ? async (request, path) => {
        const value = await performDisk(request, path)
        if (value && (request.operation === 'write' || request.operation === 'delete') &&
            (request.kind === 'roots' || request.kind === 'root' || request.kind === 'branch' || request.kind === 'leaf')) {
            try { persistence.onDiskComplete(request) } catch {}
        }
        return value
    } : performDisk

    const accessDisk = onIO ? async (request, path) => {
        const started = performance.now()
        let value, failure
        emitIO({ phase: 'start', operation: request.operation, kind: request.kind, path })
        try {
            value = await accessLocal(request, path)
            return value
        }
        catch (error) { failure = error; throw error }
        finally {
            let bytes = 0
            const data = request.data
            if (typeof data === 'string') bytes = Buffer.byteLength(data)
            else if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) bytes = data.byteLength
            else if (Array.isArray(data)) for (const chunk of data) bytes += chunk.byteLength
            else if (typeof value === 'string') bytes = Buffer.byteLength(value)
            else if (ArrayBuffer.isView(value)) bytes = value.byteLength
            emitIO({ phase: 'complete', operation: request.operation, kind: request.kind, path,
                elapsedMs: performance.now() - started, bytes, success: !failure,
                ...(failure ? { errorCode: failure.code ?? failure.name ?? 'Error' } : {}) })
        }
    } : accessLocal

    function resolvePath(request) {
        const path = persistencePath(request)
        if (path === undefined) return undefined
        if (request.kind === 'file' || request.kind === 'directory') return join(root, path)
        const scope = request.path ?? root
        return join(scope === root ? root : resolve(scope), path)
    }
    const logs = createLeafLogs(accessDisk, resolvePath, async (path, position, length, partial = false) => {
        const started = onIO && performance.now()
        let failure
        let file
        if (onIO) emitIO({ phase: 'start', operation: 'readRange', kind: 'leaf', path, position })
        try {
            file = await open(path, 'r')
            const data = Buffer.alloc(length)
            let read = 0
            while (read < length) {
                const { bytesRead } = await file.read(data, read, length - read, position + read)
                if (!bytesRead) {
                    if (partial) break
                    throw new Error('Incomplete leaf log record')
                }
                read += bytesRead
            }
            return read === length ? data : data.subarray(0, read)
        } catch (error) {
            failure = error
            throw error
        } finally {
            await file?.close()
            if (onIO) emitIO({ phase: 'complete', operation: 'readRange', kind: 'leaf', path, position, elapsedMs: performance.now() - started,
                bytes: failure ? 0 : length, success: !failure,
                ...(failure ? { errorCode: failure.code ?? failure.name ?? 'Error' } : {}) })
        }
    }, async (path, consume) => {
        const file = await open(path, 'r')
        try {
            const { size } = await file.stat()
            return await consume(async (position, length) => {
                const data = Buffer.alloc(Math.min(length, Math.max(0, size - position)))
                let read = 0
                while (read < data.length) {
                    const { bytesRead } = await file.read(data, read, data.length - read, position + read)
                    if (!bytesRead) break
                    read += bytesRead
                }
                return data.subarray(0, read)
            }, size)
        } finally { await file.close() }
    })
    const disk = createStorage(accessDisk, { ...options, resolvePath, logs })
    disk.readPersisted = request => {
        if (request.revision !== undefined) {
            const data = options.resolveResident?.({ ...request, confirmed: true })
            if (data !== undefined) return data
        }
        const read = { ...request, operation: 'read', bytes: true }
        return accessDisk(read, resolvePath(read))
    }
    // Publish a complete initial roots file without replacing a competing initializer.
    disk.initializeRoots = async request => {
        const file = resolvePath(request)
        await ensureDirectory(dirname(file))
        const temporary = `${file}.${process.pid}.${temporaryId++}.tmp`
        try {
            await writeFile(temporary, request.data, { flag: 'wx' })
            try {
                await link(temporary, file)
                if (mirrorsToBucket) persistence.onDiskComplete(request)
            } catch (error) { if (error.code !== 'EEXIST') throw error }
            return await readFile(file, 'utf8')
        } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
    }
    persistence = mirrorsToBucket ? createPersistence(disk, bucketOptions) : disk
    // Discover only canonical organization/primary directories, not leaf files.
    async function discoverLogs() {
    for await (const organization of await opendir(root)) {
        if (!organization.isDirectory()) continue
        for await (const primary of await opendir(join(root, organization.name))) {
            if (!primary.isDirectory()) continue
            const logPath = join(root, organization.name, primary.name, 'leaves.log')
            try { await access(logPath) }
            catch (error) { if (error.code === 'ENOENT') continue; throw error }
            const organizationId = decodeURIComponent(organization.name)
            const uuid = decodeURIComponent(primary.name)
            const request = { operation: 'read', kind: 'root', organizationId, primary: uuid, uuid }
            if (resolvePath(request) !== join(root, organization.name, primary.name, 'root.json')) continue
            await disk.recover(request)
            // Bound startup recovery to one discovered primary at a time.
            await localIdle()
        }
    }
    }
    const recovery = discoverLogs()
    recovery.catch(error => (options.onError ?? console.error)(error))
    const localIdle = disk.idle
    const externalIdle = persistence.idle
    const waitLocal = async () => { await recovery; await localIdle() }
    disk.idle = waitLocal
    if (mirrorsToBucket) {
        persistence.localIdle = waitLocal
        persistence.idle = async () => { await recovery; await externalIdle() }
    }
    return persistence
}

export default { init, createPersistence, createBucketTarget }
