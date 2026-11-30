import { opendir, rmdir, unlink } from 'node:fs/promises'

/** Bound temporary-fixture cleanup instead of scheduling a promise per database file. */
export async function removeFixture(path) {
    let directory
    try { directory = await opendir(path) }
    catch (error) { if (error.code === 'ENOENT') return; throw error }
    let pending = []
    const drain = async () => {
        const results = await Promise.allSettled(pending)
        pending = []
        const failure = results.find(result => result.status === 'rejected')
        if (failure) throw failure.reason
    }
    for await (const entry of directory) {
        const child = `${path}/${entry.name}`
        if (entry.isDirectory()) { await drain(); await removeFixture(child) }
        else {
            pending.push(unlink(child).catch(error => { if (error.code !== 'ENOENT') throw error }))
            if (pending.length === 32) await drain()
        }
    }
    await drain()
    await rmdir(path).catch(error => { if (error.code !== 'ENOENT') throw error })
}
