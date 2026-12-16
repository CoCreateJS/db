import { Branches } from './branches.js'

// Root directory entries reference terminal index branches, not document leaves.
export default class RootBranch extends Branches {
    constructor(size = 5120) {
        super(size, null, 'firstValue', size)
    }

    async addBranch(branch) {
        const reference = branch.reference()
        const entry = { ...reference, value: reference.firstValue }
        await this.insert(entry)
        return entry
    }
    async *select(min, max) {
        // A branch may begin before min and still overlap the requested range.
        for await (const entry of this.scan(undefined, max)) {
            if (min !== undefined && entry.lastValue < min) continue
            yield entry
        }
    }
}
