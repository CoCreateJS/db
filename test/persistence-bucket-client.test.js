import test from 'node:test'
import assert from 'node:assert/strict'
import { createBucketTarget } from '../src/server/persistence/bucket.js'

test('Bucket signatures track request content, credential rotation, and UTC date changes', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2025-01-01T23:59:59Z') })
    const captured = []
    let credentialReads = 0
    let secretAccessKey = 'fixture-secret-a', sessionToken = 'fixture-token-a'
    const target = createBucketTarget({
        endpoint: 'https://bucket.invalid', bucket: 'fixtures', prefix: 'prefix', region: 'us-west-2',
        credentials() {
            credentialReads++
            return { accessKeyId: 'fixture-access', secretAccessKey, sessionToken }
        },
        async fetch(url, { method, headers }) {
            captured.push({ method, path: url.pathname, token: headers.get('x-amz-security-token'),
                signature: headers.get('authorization').split('Signature=')[1] })
            return { ok: true, async text() { return '<IsTruncated>false</IsTruncated>' } }
        }
    })
    await target.write('folder/café', 'first')
    await target.write('folder/café', 'second')
    sessionToken = 'fixture-token-b'
    await target.has('folder/café')
    secretAccessKey = 'fixture-secret-b'
    await target.has('folder/café')
    t.mock.timers.setTime(Date.parse('2025-01-02T00:00:00Z'))
    await target.has('folder/café')
    await target.list('folder')

    assert.equal(credentialReads, 6)
    assert.deepEqual(captured.map(({ method, path, token }) => [method, path, token]), [
        ['PUT', '/fixtures/prefix/folder/caf%C3%A9', 'fixture-token-a'],
        ['PUT', '/fixtures/prefix/folder/caf%C3%A9', 'fixture-token-a'],
        ['HEAD', '/fixtures/prefix/folder/caf%C3%A9', 'fixture-token-b'],
        ['HEAD', '/fixtures/prefix/folder/caf%C3%A9', 'fixture-token-b'],
        ['HEAD', '/fixtures/prefix/folder/caf%C3%A9', 'fixture-token-b'],
        ['GET', '/fixtures', 'fixture-token-b']
    ])
    assert.deepEqual(captured.map(({ signature }) => signature), [
        'e5c0a64dcc59dbe19a2893056bf4e27866f1b84f8690e92c4a52b976811dafef',
        'dbaf76483729f419e1c37e8c3c7f154395396139abd863d707170c9b0caede85',
        '6532bd10066d02c9224f6f493d24d290cad2d0a40c57b8bd76b360e51b3b6a44',
        '46ec37047a64b196b41fdf9d4d26274b2a47c76470b49322a24369857790ffeb',
        'f22e168f10052fbc6305daf8be87f67416fbcc458e08a04bb5c60ddea4698c60',
        'cabdec0f9dcddf1e180dc6454f7c827e33b365056d23eb94e57e6de746245e1e'
    ])
})
