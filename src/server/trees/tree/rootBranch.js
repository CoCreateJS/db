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
}
