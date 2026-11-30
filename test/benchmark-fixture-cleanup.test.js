import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, readFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeFixture } from './benchmarks/shared/remove-fixture.mjs'

test('bounded fixture cleanup removes nested files without following external symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fixture-cleanup-'))
    try {
        const fixture = join(root, 'fixture'), outside = join(root, 'outside')
        await mkdir(join(fixture, 'nested'), { recursive: true })
        await writeFile(outside, 'keep')
        await Promise.all(Array.from({ length: 70 }, (_, i) => writeFile(join(fixture, 'nested', String(i)), 'test')))
        await symlink(outside, join(fixture, 'link'))
        await removeFixture(fixture)
        await assert.rejects(access(fixture), { code: 'ENOENT' })
        assert.equal(await readFile(outside, 'utf8'), 'keep')
        await removeFixture(fixture)
    } finally { await rm(root, { recursive: true, force: true }) }
})
