import { createLeafLogs } from './log.js'
import { isMissingDiskError, pathSegments, createStorage, persistencePath } from './core.js'

export { createStorage } from './core.js'

/** Initialize an isolated browser disk backed by the Origin Private File System. */
export async function init(options = {}) {
    const storage = globalThis.navigator?.storage
    if (typeof storage?.getDirectory !== 'function') throw new Error('OPFS is unavailable; Disk requires a secure browser context with Origin Private File System support')
    const root = await storage.getDirectory()
    const basePath = pathSegments(options.directory ?? 'CoCreateDB').join('/')
    const directories = new Map([['', Promise.resolve(root)]])

    function directoryFor(path, create = false) {
        const cached = directories.get(path)
        if (cached) return cached

        let parent = directories.get('')
        let key = ''
        for (const part of path.split('/')) {
            key = key ? `${key}/${part}` : part
            let current = directories.get(key)
            if (!current) {
                const directoryKey = key
                current = parent.then(directory => directory.getDirectoryHandle(part, { create }))
                directories.set(key, current)
                current.catch(() => { if (directories.get(directoryKey) === current) directories.delete(directoryKey) })
            }
            parent = current
        }
        return parent
    }

    await directoryFor(basePath, true)

    async function accessDisk(request, path) {
        const { operation, data } = request
        if (operation === 'clear') {
            const base = await directoryFor(basePath, true)
            for await (const [name] of base.entries()) await base.removeEntry(name, { recursive: true })
            directories.clear()
            directories.set('', Promise.resolve(root))
            return true
        }

        if (operation === 'list') {
            let directory
            try { directory = await directoryFor(path ?? '') }
            catch (error) { if (isMissingDiskError(error)) return []; throw error }
            const names = []
            for await (const [name] of directory.entries()) names.push(name)
            return names
        }

        if (!path) throw new Error(`Disk ${operation} requires a file path`)
        const split = path.lastIndexOf('/')
        const filename = path.slice(split + 1)
        let directory
        try { directory = await directoryFor(split < 0 ? '' : path.slice(0, split), operation === 'write') }
        catch (error) {
            if (isMissingDiskError(error) && (operation === 'has' || operation === 'delete')) return operation === 'has' ? false : true
            throw error
        }
        if (operation === 'read') {
            const file = await (await directory.getFileHandle(filename)).getFile()
            return request.bytes ? new Uint8Array(await file.arrayBuffer()) : await file.text()
        }
        if (operation === 'write') {
            const handle = await directory.getFileHandle(filename, { create: true })
            const writable = await handle.createWritable()
            try {
                if (data?.[Symbol.asyncIterator]) {
                    for await (const chunk of data) await writable.write(chunk)
                } else await writable.write(data)
                await writable.close()
            }
            catch (error) { try { await writable.abort?.() } catch {}; throw error }
            return true
        }
        if (operation === 'delete') {
            await directory.removeEntry(filename).catch(error => { if (!isMissingDiskError(error)) throw error })
            return true
        }
        try { await directory.getFileHandle(filename); return true }
        catch (error) { if (isMissingDiskError(error)) return false; throw error }
    }

    function resolvePath(request) {
        const path = persistencePath(request)
        if (path === undefined) return undefined
        const scope = request.kind === 'file' || request.kind === 'directory' ? basePath : request.path ?? basePath
        const base = scope === basePath ? basePath : pathSegments(scope).join('/')
        return path ? `${base}/${path}` : base
    }
    const logs = createLeafLogs(accessDisk, resolvePath, async (path, position, length, partial = false) => {
        const split = path.lastIndexOf('/')
        const filename = path.slice(split + 1)
        const directory = await directoryFor(split < 0 ? '' : path.slice(0, split))
        const file = await (await directory.getFileHandle(filename)).getFile()
        const bytes = new Uint8Array(await file.slice(position, position + length).arrayBuffer())
        if (!partial && bytes.byteLength !== length) throw new Error('Incomplete leaf log record')
        return bytes
    })
    return createStorage(accessDisk, { ...options, resolvePath, logs })
}

export default { init }
