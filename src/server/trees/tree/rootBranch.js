import { Branches, lower } from './branches.js'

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
        // Terminal branches partition the ordered source index.
        // The preceding start-value group can overlap the lower bound.
        let start = min
        if (min !== undefined) {
            let node = this.rootBranch
            let predecessor
            while (node.branches) {
                const at = lower(node.branches, min, (ref, value) =>
                    ref.lastValue < value ? -1 : ref.lastValue > value ? 1 : 0)
                if (at > 0) predecessor = node.branches[at - 1].lastValue
                if (at === node.branches.length) break
                node = node.branches[at]
            }
            if (node.entries) {
                const at = lower(node.entries, min, (group, value) =>
                    group[0] < value ? -1 : group[0] > value ? 1 : 0)
                if (at > 0) predecessor = node.entries[at - 1][0]
            }
            start = predecessor ?? min
            // Equal start values can span pages; scan the entire boundary group.
        }
        for await (const entry of this.scan(start, max)) {
            if (min !== undefined && entry.lastValue < min) continue
            yield entry
        }
    }
}
