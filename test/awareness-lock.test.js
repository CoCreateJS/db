import test from 'node:test'
import assert from 'node:assert/strict'
import { withAwarenessLock } from '../src/client/awareness-lock.js'

test('awareness lock serializes the complete operation and releases after failure', async () => {
    const name = `test:${crypto.randomUUID()}`
    const order = []
    let enterFirst
    let releaseFirst
    const firstEntered = new Promise(resolve => { enterFirst = resolve })
    const firstGate = new Promise(resolve => { releaseFirst = resolve })
    const first = withAwarenessLock(name, async () => {
        order.push('first:start')
        enterFirst()
        await firstGate
        order.push('first:end')
    })
    await firstEntered
    const second = withAwarenessLock(name, async () => { order.push('second') })
    await Promise.resolve()
    assert.deepEqual(order, ['first:start'])
    releaseFirst()
    await Promise.all([first, second])
    assert.deepEqual(order, ['first:start', 'first:end', 'second'])

    await assert.rejects(withAwarenessLock(name, async () => { throw new Error('expected') }), /expected/)
    assert.equal(await withAwarenessLock(name, async () => 'released'), 'released')
})
