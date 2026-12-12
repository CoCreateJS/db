import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { persistencePath } from '../src/server/persistence/core.js'
import { init as initServerDisk } from '../src/server/persistence/server.js'
import { init as initClientDisk } from '../src/server/persistence/client.js'
import { createPersistence } from '../src/server/persistence/bucket-stage.js'

function requests() {
    const organizationId = 'org.one', primary = 'primary.one'
    return [
        { operation: 'write', kind: 'roots', uuid: organizationId, organizationId, data: '{}' },
        { operation: 'write', kind: 'root', uuid: primary, primary, organizationId, data: '{}' },
        { operation: 'write', kind: 'branch', uuid: 'branch.one', primary, organizationId, data: '{}' },
        { operation: 'write', kind: 'leaf', uuid: 'leaf.one', primary, organizationId, data: '{}' }
    ]
}

class FileHandle {
    constructor() { this.data = '' }
    async createWritable() {
        return { write: async data => { this.data = String(data) }, close: async () => {}, abort: async () => {} }
    }
    async getFile() {
        const data = this.data
        return { text: async () => data, slice: (start, end) => ({ text: async () => data.slice(start, end) }) }
    }
}

class DirectoryHandle {
    constructor() { this.directories = new Map(); this.files = new Map() }
    async getDirectoryHandle(name, { create = false } = {}) {
        let directory = this.directories.get(name)
        if (!directory && create) this.directories.set(name, directory = new DirectoryHandle())
        if (!directory) throw new DOMException('Missing directory', 'NotFoundError')
        return directory
    }
    async getFileHandle(name, { create = false } = {}) {
        let file = this.files.get(name)
        if (!file && create) this.files.set(name, file = new FileHandle())
        if (!file) throw new DOMException('Missing file', 'NotFoundError')
        return file
    }
    async removeEntry(name) { if (!this.files.delete(name) && !this.directories.delete(name)) throw new DOMException('Missing entry', 'NotFoundError') }
    async *entries() {
        for (const entry of this.directories) yield entry
        for (const entry of this.files) yield entry
    }
}

async function filePaths(root, prefix = '') {
    const paths = []
    for (const [name, directory] of root.directories) paths.push(...await filePaths(directory, `${prefix}${name}/`))
    for (const name of root.files.keys()) paths.push(`${prefix}${name}`)
    return paths
}

test('filesystem, OPFS, Bucket and shared path resolution use the same four resource paths', async () => {
    const values = requests()
    const expected = values.map(request => persistencePath(request))
    assert.deepEqual(expected, [
        'org%2Eone/roots.json',
        'org%2Eone/primary%2Eone/root.json',
        'org%2Eone/primary%2Eone/branch/branch%2Eone.json',
        'org%2Eone/primary%2Eone/leaf/6c6561662e6f6e65.json'
    ])
    assert.throws(() => persistencePath({ ...values[1], uuid: 'other' }), /uuid must equal primary/)

    const directory = await mkdtemp(join(tmpdir(), 'db-canonical-paths-'))
    try {
        const filesystemPaths = []
        const filesystem = await initServerDisk({ directory, onIO: event => {
            if (event.phase === 'start' && event.operation === 'write') filesystemPaths.push(relative(directory, event.path).replaceAll('\\', '/'))
        } })
        for (const request of values) filesystem.execute(request)
        await filesystem.idle()
        assert.deepEqual(filesystemPaths.sort(), expected.sort())

        const opfsRoot = new DirectoryHandle()
        const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => opfsRoot } } })
        try {
            const opfs = await initClientDisk({ directory: 'path-contract' })
            for (const request of values) opfs.execute(request)
            await opfs.idle()
            const storedPaths = (await filePaths(opfsRoot)).filter(path => path.startsWith('path-contract/'))
                .map(path => path.slice('path-contract/'.length)).sort()
            assert.deepEqual(storedPaths, expected)
        } finally {
            if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator)
            else delete globalThis.navigator
        }

        const bucketPaths = []
        const disk = { queue: {}, execute: async request => request.operation === 'read' ? undefined : true }
        const bucket = createPersistence(disk, { targets: [{ url: 'https://bucket.invalid', prefix: 'configured-prefix', signing: false,
            async fetch(url) { bucketPaths.push(decodeURIComponent(new URL(url).pathname).replace(/^\/configured-prefix\//, '')); return { ok: true, async text() { return '{}' } } }
        }] })
        for (const request of values) await bucket.execute({ ...request, operation: 'read' })
        assert.deepEqual(bucketPaths.sort(), expected)
    } finally { await rm(directory, { recursive: true, force: true }) }
})
