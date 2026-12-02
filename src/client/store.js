export function request(operation) {
    return new Promise((resolve, reject) => {
        operation.onsuccess = () => resolve(operation.result)
        operation.onerror = () => reject(operation.error)
    })
}

export function open(name, stores) {
    const connection = indexedDB.open(name, 1)
    connection.onupgradeneeded = () => {
        for (const name of stores) connection.result.createObjectStore(name)
    }
    return request(connection)
}

export async function transact(db, stores, mode, execute) {
    const tx = db.transaction(stores, mode)
    const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
    })
    done.catch(() => {})
    try {
        const result = await execute(tx)
        await done
        return result
    } catch (error) {
        try { tx.abort() } catch {} // A failed request can have aborted the transaction already.
        await done.catch(() => {})
        throw error
    }
}
