import { Branches, lower } from './branches.js'

// Root directory entries reference terminal index branches, not document leaves.
export default class RootBranch extends Branches {
    constructor(size = 5120) {
        super(size, null, 'firstValue', size)
        this.terminals = new Map()
        this.entryCount = 0
    }

    async addBranch(branch) {
        const reference = branch.reference()
        // Order equal values by the first UUID while retaining the terminal UUID.
        const entry = { ...reference, sortUuid: reference.firstUuid, value: reference.firstValue }
        await this.insert(entry)
        return entry
    }
    initializeSource(index) {
        return this.bindSource(index, true)
    }

    bindSource(index, independent) {
        this.independent = independent
        this.source = index
        index.changedBranches.clear()
        index.onBranchesChanged = () => this.reconcile()
        index.directory = this
        return this
    }

    async attach(index, { independent = false } = {}) {
        this.independent = independent
        this.source = index
        await index.initialize()
        index.changedBranches.clear()
        const visit = async node => {
            node = await node.toMemory()
            if (node.branches) {
                for (let i = 0; i < node.branches.length; i++)
                    await visit(await index.resolveChild(node, i))
            } else if (node.length) {
                await this.updateTerminal(node)
            }
        }
        if (index.rootBranch) await visit(index.rootBranch)
        if (this.independent) {
            for (const branch of this.terminals.values()) {
                branch.parent = null
                branch.parentUuid = null
            }
        }
        return this.bindSource(index, independent)
    }

    async updateTerminal(branch, active = true) {
        const previous = branch.directoryEntry
        if (previous) {
            await this.remove(previous)
            this.entryCount -= previous.length
        }
        branch.directoryEntry = undefined
        this.terminals.delete(branch.uuid)
        if (active && !branch.branches && branch.length) {
            branch.directoryEntry = await this.addBranch(branch)
            this.terminals.set(branch.uuid, branch)
            this.entryCount += branch.directoryEntry.length
        }
    }

    async reconcile() {
        const index = this.source
        const changes = [...index.changedBranches]
        for (const node of changes) index.changedBranches.delete(node)
        for (const node of changes)
            await this.updateTerminal(node, Boolean(this.independent || node.parent || node === index.rootBranch))
        this.changedBranches.clear()
        return this
    }

    async splitTerminal(left, right) {
        await this.updateTerminal(left)
        await this.updateTerminal(right)
        this.source.changedBranches.delete(left)
        this.source.changedBranches.delete(right)
        this.changedBranches.clear()
    }

    async removeTerminal(branch) {
        await this.updateTerminal(branch, false)
        this.source.changedBranches.delete(branch)
        this.changedBranches.clear()
    }

    metadata() {
        let node = this.rootBranch
        while (node.branches) node = node.branches.at(-1)
        const last = node.entries.at(-1)?.[1].at(-1)
        return {
            count: this.entryCount,
            min: this.rootBranch.firstValue,
            max: last?.lastValue
        }
    }

    async locateTerminal(entry) {
        let last
        for await (const reference of this.select(entry.value, undefined)) {
            const branch = this.terminals.get(reference.uuid)
            if (!branch) continue
            last = branch
            if (reference.lastValue > entry.value ||
                (reference.lastValue === entry.value && reference.lastUuid >= entry.uuid))
                return branch
        }
        if (last) return last
        // Insertion beyond the current maximum belongs to the rightmost branch.
        let node = this.rootBranch
        while (node.branches) node = node.branches.at(-1)
        const reference = node.entries.at(-1)?.[1].at(-1)
        return reference && this.terminals.get(reference.uuid)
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
