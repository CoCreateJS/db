const localLocks = new Map()

export async function withAwarenessLock(name, execute, locks = globalThis.navigator?.locks) {
    if (typeof locks?.request === 'function')
        return locks.request(name, { mode: 'exclusive' }, execute)

    const previous = localLocks.get(name) ?? Promise.resolve()
    let release
    const current = new Promise(resolve => { release = resolve })
    const tail = previous.catch(() => {}).then(() => current)
    localLocks.set(name, tail)
    await previous.catch(() => {})
    try {
        return await execute()
    } finally {
        release()
        if (localLocks.get(name) === tail) localLocks.delete(name)
    }
}

export function holdAwarenessConnection(name, locks = globalThis.navigator?.locks) {
    if (typeof locks?.request !== 'function') return undefined
    let release
    const gate = new Promise(resolve => { release = resolve })
    const ready = locks.request(name, { mode: 'shared' }, () => gate)
    return { release, ready }
}
