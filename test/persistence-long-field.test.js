import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { init, persistencePath } from '../src/server/persistence/index.js'

const scope = { organizationId: 'org', seeds: { storage: 'storage', database: 'app', array: 'items' } }
const fieldEncoding = key => encodeURIComponent(key).replaceAll('.', '%2E')
const structuralPath = (kind, uuid, key, operation = 'write') =>
    persistencePath({ operation, kind, uuid, key, ...scope })
const components = (path, kind, suffix) => {
    const marker = `/${kind === 'branch' ? 'branches' : 'roots'}/`
    const start = path.indexOf(marker) + marker.length
    const end = suffix ? path.lastIndexOf(`/${suffix}`) : path.length
    return path.slice(start, end).split('/')
}

async function fixture(t, options = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-long-field-'))
    const persistence = await init({ directory, ...options })
    t.after(async () => {
        try { await persistence.idle() } catch {}
        await rm(directory, { recursive: true, force: true })
    })
    return { directory, persistence }
}

function encodeRecord(request) {
    const { data: payload, ...metadataValue } = request
    const metadata = Buffer.from(JSON.stringify(metadataValue))
    const data = Buffer.from(payload)
    const header = Buffer.alloc(9)
    header.writeUInt32LE(metadata.length, 1)
    header.writeUInt32LE(data.length, 5)
    return Buffer.concat([header, metadata, data])
}

test('field path addresses preserve existing short paths and chunk longer encoded paths', () => {
    for (const length of [254, 255, 256, 263, 511, 512, 513, 800]) {
        const key = 'a'.repeat(length)
        const encoded = fieldEncoding(key)
        const root = structuralPath('root', 0, key)
        const list = structuralPath('root', 0, key, 'list')
        const rootComponents = components(root, 'root', '0.json')
        const listComponents = components(list, 'root')

        assert.equal(rootComponents.join(''), encoded)
        assert.deepEqual(listComponents, rootComponents)
        assert.ok(rootComponents.every(part => Buffer.byteLength(part) <= 255))
        assert.equal(rootComponents.length, Math.ceil(encoded.length / 255))
        if (length <= 255) assert.equal(rootComponents.length, 1)
        assert.ok(root.endsWith('/0.json'))
    }
})

test('field chunks preserve Unicode and special-character encoding', () => {
    const key = 'café/🌊.%[]?'.repeat(32)
    const encoded = fieldEncoding(key)
    const path = structuralPath('branch', 'branch-dynamic', key)
    const chunks = components(path, 'branch', `u${Buffer.from('branch-dynamic').toString('hex')}.json`)

    assert.ok(encoded.length > 255)
    assert.equal(chunks.join(''), encoded)
    assert.ok(chunks.every(part => Buffer.byteLength(part) <= 255))
    assert.match(path, /%2F/)
    assert.match(path, /%C3%A9/)
    assert.match(path, /%F0%9F%8C%8A/)
})

test('long field prefixes remain distinct for Root and Branch IDs and listings', async t => {
    const { persistence } = await fixture(t)
    const field = 'x'.repeat(255)
    const descendant = `${field}y`
    const root = { operation: 'write', kind: 'root', ...scope, key: field, uuid: 0, data: '{"root":0}' }
    const childRoot = { ...root, key: descendant, uuid: 'root-dynamic', data: '{"root":"dynamic"}' }
    const branch = { ...root, kind: 'branch', data: '{"branch":0}' }
    const childBranch = { ...childRoot, kind: 'branch', uuid: 'branch-dynamic', data: '{"branch":"dynamic"}' }

    await Promise.all([persistence.execute(root), persistence.execute(childRoot),
        persistence.execute(branch), persistence.execute(childBranch)])
    await persistence.idle()

    assert.notEqual(structuralPath('root', 0, field), structuralPath('root', 0, descendant))
    assert.deepEqual(await persistence.execute({ ...root, operation: 'list' }), [0])
    assert.deepEqual(await persistence.execute({ ...childRoot, operation: 'list' }), ['root-dynamic'])
    assert.deepEqual(await persistence.execute({ ...branch, operation: 'list' }), [0])
    assert.deepEqual(await persistence.execute({ ...childBranch, operation: 'list' }), ['branch-dynamic'])
    assert.equal(await persistence.execute({ ...root, operation: 'read' }), root.data)
    assert.equal(await persistence.execute({ ...childRoot, operation: 'read' }), childRoot.data)
    assert.equal(await persistence.execute({ ...branch, operation: 'read' }), branch.data)
    assert.equal(await persistence.execute({ ...childBranch, operation: 'read' }), childBranch.data)
})

test('long Root and Branch operations share the named Sprout operation log', async t => {
    const { directory, persistence } = await fixture(t)
    const root = { operation: 'write', kind: 'root', ...scope, key: 'r'.repeat(263), uuid: 0, data: '{}' }
    const branch = { operation: 'write', kind: 'branch', ...scope, key: 'b'.repeat(520), uuid: 'dynamic-branch', data: '{}' }
    await Promise.all([persistence.execute(root), persistence.execute(branch)])
    await persistence.idle()

    const owner = join(directory, 'org', 'storage', 'app', 'items')
    assert.ok((await readdir(join(owner, 'log'))).length > 0)
    const nestedLogs = []
    async function visit(path) {
        for (const entry of await readdir(path, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue
            const child = join(path, entry.name)
            if (entry.name === 'log') nestedLogs.push(child)
            else await visit(child)
        }
    }
    await visit(owner)
    assert.deepEqual(nestedLogs, [join(owner, 'log')])
})

test('startup recovery and export retain long structural field addresses', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-long-field-recovery-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const field = `actions.${'long'.repeat(70)}`
    const transferScope = { organizationId: 'org', seeds: { storage: 'storage' } }
    const seed = 'org/storage/sprout.json'
    const requests = [
        { operation: 'write', kind: 'sprouts', organizationId: 'org', seed: 'org', uuid: 'org',
            data: JSON.stringify({ seeds: { storage: {} } }) },
        { operation: 'write', kind: 'sprout', ...transferScope, seed, uuid: seed,
            data: JSON.stringify({ indexes: [{ key: field }] }) },
        { operation: 'write', kind: 'root', ...transferScope, seed, key: field, uuid: 0, data: '{"kind":"root"}' },
        { operation: 'write', kind: 'branch', ...transferScope, seed, key: field, uuid: 'branch-recovered', data: '{"kind":"branch"}' }
    ]
    const initial = await init({ directory })
    await initial.execute(requests[0])
    await initial.execute(requests[1])
    await initial.idle()
    const logDirectory = join(directory, 'org', 'storage', 'log', '0')
    await mkdir(logDirectory, { recursive: true })
    await writeFile(join(logDirectory, 'incoming'), Buffer.concat(requests.slice(2).map(encodeRecord)))

    const sent = []
    const persistence = await init({ directory, server: { async send(request) {
        sent.push(request)
        return { success: true, data: { accepted: true } }
    } } })
    t.after(async () => { try { await persistence.idle() } catch {} })
    assert.equal(await persistence.execute({ ...requests[2], operation: 'read' }), requests[2].data)
    assert.equal(await persistence.execute({ ...requests[3], operation: 'read' }), requests[3].data)
    assert.deepEqual(await persistence.execute({ ...requests[2], operation: 'list' }), [0])
    assert.deepEqual(await persistence.execute({ ...requests[3], operation: 'list' }), ['branch-recovered'])

    const exported = await persistence.execute({ operation: 'export', organizationId: 'org', server: 'remote' })
    assert.ok(exported.count >= 4)
    assert.ok(sent.some(request => request.kind === 'root' && request.key === field && request.uuid === 0))
    assert.ok(sent.some(request => request.kind === 'branch' && request.key === field && request.uuid === 'branch-recovered'))
})

test('path-resolution failures call onError before the original error is rethrown', async t => {
    const errors = []
    const { persistence } = await fixture(t, { onError: (error, request) => errors.push({ error, request }) })
    const request = { operation: 'write', kind: 'root', ...scope, key: 'valid-field', uuid: -1, data: '{}' }

    await assert.rejects(persistence.execute(request), /non-negative integer id/)
    assert.equal(errors.length, 1)
    assert.match(errors[0].error.message, /non-negative integer id/)
    assert.equal(errors[0].request.kind, 'root')
    assert.equal(errors[0].request.key, 'valid-field')
})
