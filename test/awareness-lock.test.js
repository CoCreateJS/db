import test from 'node:test'
import assert from 'node:assert/strict'
import { holdAwarenessConnection, withAwarenessLock } from '../src/client/awareness-lock.js'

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

test('same-runtime fallback serializes operations and removes completed lock entries', async () => {
    const name = `test-fallback:${crypto.randomUUID()}`
    const order = []
    let releaseFirst
    let enterFirst
    const firstGate = new Promise(resolve => { releaseFirst = resolve })
    const firstEntered = new Promise(resolve => { enterFirst = resolve })
    const first = withAwarenessLock(name, async () => {
        order.push('first:start')
        enterFirst()
        await firstGate
        order.push('first:end')
    }, null)
    await firstEntered
    const second = withAwarenessLock(name, async () => { order.push('second') }, null)
    releaseFirst()
    await Promise.all([first, second])
    assert.deepEqual(order, ['first:start', 'first:end', 'second'])
    await assert.rejects(withAwarenessLock(name, async () => { throw new Error('expected fallback') }, null), /expected fallback/)
    assert.equal(await withAwarenessLock(name, async () => 'released', null), 'released')
})

test('endpoint cleanup waits while another browser connection holds its shared lock', async () => {
    const name = `test-connections:${crypto.randomUUID()}`
    const connection = holdAwarenessConnection(name)
    let cleaned = false
    const cleanup = withAwarenessLock(name, async () => { cleaned = true })
    await Promise.resolve()
    assert.equal(cleaned, false)
    connection.release()
    await Promise.all([connection.ready, cleanup])
    assert.equal(cleaned, true)
})
