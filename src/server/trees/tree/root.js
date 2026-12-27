import { Branches, lower, order, compare } from './branches.js'

// Root directory entries reference terminal index branches, not document leaves.
export default class Root extends Branches {
    constructor(policy = { length: 5120, bytes: 0 }, local = null, rootUuid, key) {
        const length = typeof policy === 'number' ? policy : policy.length || Infinity
        super(length, local, key, length, rootUuid ?? 0)
        this.capacity.bytes = policy.bytes ?? 0
        this.kind = 'root'
        this.terminals = new Map()
        this.entryCount = 0
        this.minimum = undefined
    }

    serializeEntry({ uuid, length, firstValue, lastValue, firstUuid, lastUuid }) {
        return { uuid, length, firstValue, lastValue, firstUuid, lastUuid }
    }

    restoreEntry(reference, node, value) {
        return { ...reference, value, sortUuid: reference.firstUuid, index: node, tree: this }
    }
    bindSource(index) {
        this.source = index
        index.changedBranches.clear()
        index.onBranchesChanged = () => this.reconcile()
        index.directory = this
        return this
    }

    async restoreSource(index, reference) {
        await this.initialize()
        this.entryCount = reference.count ?? 0
        this.minimum = reference.min
        this.maximum = reference.max
        return this.bindSource(index)
    }

    async attach(index) {
        this.source = index
        await index.initialize()
        const visit = async node => {
            node = await node.toMemory()
            if (node.branches) {
                for (let i = 0; i < node.branches.length; i++)
                    await visit(await index.resolveChild(node, i))
            } else {
                node.parent = null
                node.parentUuid = null
                await this.updateTerminal(node)
            }
        }
        if (index.topBranch) await visit(index.topBranch)
        return this.bindSource(index)
    }

    refreshFirstBoundary(previous, branch) {
        const page = previous.index
        const groups = page.entries
        const boundary = { value: branch.firstValue, sortUuid: branch.firstUuid }
        const direction = order(boundary, previous)
        if (direction > 0) {
            // A deletion advances within the previous terminal's ordered interval.
            if (order(boundary, { value: previous.lastValue, sortUuid: previous.lastUuid }) > 0)
                return false
            const i = lower(groups, previous.value, (group, value) =>
                compare(group[0], value))
            const group = groups[i]
            const j = group?.[1].indexOf(previous) ?? -1
            if (j < 0) return false
            const next = group[1][j + 1] ?? groups[i + 1]?.[1][0]
            if (next && order(boundary, next) >= 0) return false
            for (let node = page; node.parent; node = node.parent)
                if (node.parent.onDisk || !node.parent.branches?.includes(node)) return false
            if (compare(group[0], boundary.value) !== 0) {
                if (j !== group[1].length - 1) return false
                const following = groups[i + 1]
                if (following && compare(boundary.value, following[0]) > 0) return false
                if (group[1].length === 1 && (!following || compare(following[0], boundary.value) !== 0)) {
                    group[0] = boundary.value
                } else {
                    group[1].splice(j, 1)
                    if (!group[1].length) groups.splice(i, 1)
                    const at = group[1].length ? i + 1 : i
                    if (following && compare(following[0], boundary.value) === 0)
                        following[1].unshift(previous)
                    else groups.splice(at, 0, [boundary.value, [previous]])
                }
            }
            previous.value = boundary.value
            previous.sortUuid = boundary.sortUuid
            return true
        }
        const group = groups?.[0]
        if (group?.[1][0] !== previous) return false
        // Only the global first reference can move left without crossing a neighbor.
        for (let node = page; node.parent; node = node.parent)
            if (node.parent.onDisk || node.parent.branches?.[0] !== node) return false
        let top = page
        while (top.parent) top = top.parent
        if (top !== this.topBranch) return false
        if (order({ value: branch.firstValue, sortUuid: branch.firstUuid }, previous) >= 0)
            return false
        if (compare(group[0], branch.firstValue) !== 0) {
            if (group[1].length !== 1) return false
            group[0] = branch.firstValue
        }
        previous.value = branch.firstValue
        previous.sortUuid = branch.firstUuid
        return true
    }

    refreshTerminal(branch) {
        const previous = branch.directoryEntry
        if (!previous || branch.branches || !branch.length ||
            !previous.index || previous.index.onDisk || !previous.index.entries)
            return false
        const previousFirst = previous.firstValue
        const groups = previous.index.entries
        if (groups[0]?.[1][0] !== previous) {
            const i = lower(groups, previous.value, (group, value) =>
                compare(group[0], value))
            const group = groups[i]
            if (!group || compare(group[0], previous.value) !== 0)
                return false
            const j = lower(group[1], previous, order)
            if (group[1][j] !== previous)
                return false
        }
        const boundaryChanged = !Object.is(previous.firstValue, branch.firstValue) ||
            previous.firstUuid !== branch.firstUuid
        if (boundaryChanged && !this.refreshFirstBoundary(previous, branch))
            return false
        if (boundaryChanged && Object.is(this.minimum, previousFirst) &&
            compare(branch.firstValue, previousFirst) > 0) this.minimumDirty = true
        const delta = branch.length - previous.length
        if (boundaryChanged || delta || !Object.is(previous.lastValue, branch.lastValue) ||
            previous.lastUuid !== branch.lastUuid) {
            previous.length = branch.length
            previous.firstValue = branch.firstValue
            previous.lastValue = branch.lastValue
            previous.firstUuid = branch.firstUuid
            previous.lastUuid = branch.lastUuid
            this.entryCount += delta
            previous.index.refreshBounds(false, boundaryChanged)
            if (boundaryChanged)
                for (let node = previous.index.parent; node; node = node.parent)
                    node.refreshBounds()
        }
        if (this.minimum === undefined || compare(branch.firstValue, this.minimum) < 0)
            this.minimum = branch.firstValue
        this.source.changedBranches.delete(branch)
        return true
    }

    async refreshMinimumIfDirty() {
        if (!this.minimumDirty) return
        this.minimumDirty = false
        await this.refreshMinimum()
    }

    async updateTerminal(branch, active = true) {
        const previous = branch.directoryEntry
        const previousFirst = previous?.firstValue
        const previousLast = previous?.lastValue
        if (!active && !branch.length && previous) {
            let surplus = false
            if (branch.uuid !== 0) {
                for await (const reference of this.select()) {
                    if (reference.uuid === branch.uuid) continue
                    surplus = true
                    break
                }
            }
            if (branch.uuid === 0 || !surplus) {
                this.entryCount -= previous.length
                previous.length = 0
                branch.directoryEntry = previous
                this.terminals.set(branch.uuid, branch)
                await this.refresh(previous.index)
                if (Object.is(this.minimum, previousFirst)) await this.refreshMinimum()
                await this.updateMaximum(previousLast, undefined)
                this.source.changedBranches.delete(branch)
                return
            }
        }
        if (active && this.refreshTerminal(branch)) {
            await this.updateMaximum(previousLast, branch.lastValue)
            await this.refreshMinimumIfDirty()
            if (this.minimum === undefined || compare(branch.firstValue, this.minimum) < 0)
                this.minimum = branch.firstValue
            return
        }
        if (previous) {
            // A cold page may restore a different object for the same reference.
            const page = await this.locate(previous)
            const i = lower(page.entries, previous.value, (group, value) =>
                compare(group[0], value))
            const group = page.entries[i]?.[1]
            const j = group ? lower(group, previous, order) : -1
            const resident = group?.[j]
            if (!resident || resident.uuid !== previous.uuid || order(resident, previous) !== 0)
                throw Error(`Missing terminal reference ${previous.uuid}`)
            await this.remove(resident)
            this.entryCount -= resident.length
        }
        branch.directoryEntry = undefined
        this.terminals.delete(branch.uuid)
        if (active && !branch.branches) {
            const reference = branch.reference()
            // Order equal values by the first UUID while retaining the terminal UUID.
            const directoryEntry = { ...reference, sortUuid: reference.firstUuid, value: reference.firstValue }
            await this.insert(directoryEntry)
            branch.directoryEntry = directoryEntry
            this.terminals.set(branch.uuid, branch)
            this.entryCount += branch.directoryEntry.length
            if (branch.length && (this.minimum === undefined || compare(branch.firstValue, this.minimum) < 0))
                this.minimum = branch.firstValue
        }
        if (!active && !branch.length && previous) this.source.local?.discard(branch)
        this.source.changedBranches.delete(branch)
        if (previousFirst !== undefined && Object.is(this.minimum, previousFirst) &&
            (!branch.directoryEntry || compare(branch.directoryEntry.firstValue, previousFirst) > 0))
            await this.refreshMinimum()
        await this.updateMaximum(previousLast, branch.directoryEntry?.lastValue)
    }

    updateMaximum(previous, current) {
        if (!this.entryCount) {
            this.maximum = undefined
            return
        }
        if (this.maximum === undefined)
            return this.refreshMaximum()
        if (current !== undefined && compare(current, this.maximum) > 0) {
            this.maximum = current
            return
        }
        if (previous !== undefined && compare(previous, this.maximum) === 0 && (current === undefined || compare(current, previous) < 0))
            return this.refreshMaximum()
    }

    async refreshMaximum() {
        this.maximum = undefined
        for await (const reference of this.select())
            if (reference.length) this.maximum = reference.lastValue
    }

    async refreshMinimum() {
        this.minimum = undefined
        for await (const reference of this.select()) {
            if (!reference.length) continue
            this.minimum = reference.firstValue
            return
        }
    }

    async reconcile() {
        const index = this.source
        for (const node of index.changedBranches)
            await this.updateTerminal(node)
        return this
    }

    async references() {
        const references = []
        for await (const entry of this.select()) references.push(this.serializeEntry(entry))
        return references
    }

    residentReferences() {
        const references = []
        const visit = node => {
            if (!node || node.onDisk) return
            if (node.branches) {
                for (const child of node.branches) visit(child)
            } else if (node.entries) {
                for (const [, entries] of node.entries)
                    for (const entry of entries) references.push(this.serializeEntry(entry))
            }
        }
        visit(this.topBranch)
        return references
    }

    metadata() {
        return {
            count: this.entryCount,
            min: this.entryCount ? this.minimum : undefined,
            max: this.entryCount ? this.maximum : undefined
        }
    }

    resolveTerminal(reference) {
        if (!reference) return
        const bind = branch => {
            if (!branch) throw Error(`Missing terminal branch ${reference.uuid}`)
            branch.directoryEntry = reference
            this.terminals.set(branch.uuid, branch)
            return branch
        }
        const resident = this.source.local?.get(this.source, reference.uuid) ?? this.terminals.get(reference.uuid)
        if (resident?.tree === this.source && !resident.onDisk) return bind(resident)
        return this.source.loadUuid(reference.uuid).then(bind)
    }

    async findTerminal(uuid, min, max) {
        for await (const reference of this.select(min, max))
            if (reference.uuid === uuid) return this.resolveTerminal(reference)
    }

    locateTerminal(entry) {
        const node = this.locateResident(entry)
        return node ? this.locateTerminalIn(node, entry) :
            this.locate(entry).then(node => this.locateTerminalIn(node, entry))
    }

    locateTerminalIn(node, entry) {
        if (!node) return
        const at = lower(node.entries, entry.value, (group, value) =>
            compare(group[0], value))
        let reference
        if (node.entries[at] && compare(node.entries[at][0], entry.value) === 0) {
            const group = node.entries[at][1]
            const i = lower(group, entry, order)
            reference = group[i] && order(group[i], entry) === 0
                ? group[i] : group[i - 1]
        }
        reference ??= node.entries[at - 1]?.[1].at(-1)
        if (reference) return this.resolveTerminal(reference)
        if (!node.parent) return this.resolveTerminal(node.entries[0]?.[1][0])
        return node.neighbor(-1).then(previous =>
            this.resolveTerminal(previous?.entries.at(-1)?.[1].at(-1) ?? node.entries[0]?.[1][0]))
    }

    async *select(min, max) {
        // Terminal branches partition the ordered source index.
        // The preceding start-value group can overlap the lower bound.
        let start = min
        if (min !== undefined) {
            let node = await this.topBranch.toMemory()
            let predecessor
            while (node.branches) {
                const at = lower(node.branches, min, (ref, value) =>
                    compare(ref.lastValue, value))
                if (at > 0) predecessor = node.branches[at - 1].lastValue
                if (at === node.branches.length) break
                node = await this.resolveChild(node, at)
            }
            if (node.entries) {
                const at = lower(node.entries, min, (group, value) =>
                    compare(group[0], value))
                if (at > 0) predecessor = node.entries[at - 1][0]
            }
            start = predecessor ?? min
            // Equal start values can span pages; scan the entire boundary group.
        }
        for await (const entry of this.scan(start, max)) {
            if (min !== undefined && compare(entry.lastValue, min) < 0) continue
            yield entry
        }
    }
}
