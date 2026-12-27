import { uuid } from '@cocreate/utils'
import { revision, touchRevision } from '../revision.js'
import { restoreIndexEntry, type } from './leaves.js'

const UUID = Symbol('indexUuid')
export const isStructuralId = id => typeof id === 'string' ? id.length > 0 : Number.isSafeInteger(id) && id >= 0
function missingBranch(id, key) {
    return Object.assign(new Error(`Missing persisted index branch ${id} for "${key}"`), {
        code: 'DB_INDEX_BRANCH_MISSING'
    })
}

const typeOrder = new Map([
    ['null', 0], ['boolean', 1], ['number', 2], ['string', 3], ['array', 4], ['object', 5]
])
export function compare(a,b) {
    const aType = type(a), bType = type(b)
    if (aType !== bType) return typeOrder.get(aType) - typeOrder.get(bType)
    if (aType === 'array' || aType === 'object') {
        a = JSON.stringify(a)
        b = JSON.stringify(b)
    }
    return a < b ? -1 : a > b ? 1 : 0
}
const entryUuid = entry => entry.sortUuid ?? entry.uuid
export const order = (a,b) => compare(a.value,b.value) || compare(entryUuid(a),entryUuid(b))
export function lower(items,value,compare){
    let first=0,last=items.length
    while(first<last){const middle=(first+last)>>>1; if(compare(items[middle],value)<0) first=middle+1; else last=middle}
    return first
}
class Branch {
    constructor(parent=null,tree=parent?.tree,data){
        this[UUID]=data?.uuid??uuid();this.tree=tree;this.onDisk=false;this.parent=parent
        this.parentUuid=parent?.uuid??data?.parent??null;this.previousUuid=data?.previous??null;this.nextUuid=data?.next??null
        if(data?.branches){this.branches=data.branches.map(ref=>({...ref}));delete this.entries}
        else if(data?.entries)this.entries=data.entries.map(([value,ids])=>[value,ids.map(id=>tree.local.restore(id,this,value))])
        else this.entries=[]
        this.length=data?.length??0;this.firstValue=data?.firstValue;this.lastValue=data?.lastValue;this.firstUuid=data?.firstUuid;this.lastUuid=data?.lastUuid
        this.created = data ? data.created : { on: Date.now() }
        this.updated = data?.updated
        this.bytes = data?.bytes
        touchRevision(this)
        if(!data)this.refresh(true)
        tree?.local?.add(this)
    }
    get uuid(){return this[UUID]}
    getUuid(){return this[UUID]}
    async toMemory() {
        if (!this.onDisk) return this
        const local = this.tree?.local
        if (!local) throw Error('Cannot hydrate an index without storage')
        const resident=await this.tree?.loadUuid?.(this.uuid)
        if(resident&&resident!==this)return resident
        const data = await local.read(this)
        if (data === undefined) throw missingBranch(this.uuid, this.tree.key)
        if(!this.parent&&data.parent!==null&&data.parent!==undefined)this.parent=await this.tree.loadUuid(data.parent)
        await this.restore(data)
        const siblings=this.parent?.branches
        const position=siblings?.findIndex(ref=>ref!==this&&ref.uuid===this.uuid)??-1
        if(position>=0)siblings[position]=this
        return this
    }
    restore(data) {
        this.created = data.created
        this.updated = data.updated
        this.bytes = data.bytes
        this.parentUuid=this.parent?.uuid??data.parent??null;this.previousUuid=data.previous??null;this.nextUuid=data.next??null
        if(data.branches){this.branches=data.branches.map(ref=>({...ref}));delete this.entries}
        else this.entries=data.entries.map(([value,ids])=>[value,ids.map(id=>this.tree.local.restore(id,this,value))])
        this.length=data.length??0;this.firstValue=data.firstValue;this.lastValue=data.lastValue;this.firstUuid=data.firstUuid;this.lastUuid=data.lastUuid
        this.onDisk = false
        this.tree.local.add(this)
        return this
    }
    async getParent(){const current=await this.toMemory();if(current!==this)return current.getParent();const parent=this.parent?await this.parent.toMemory():this.parentUuid!=null?await this.tree?.loadUuid(this.parentUuid):null;return parent??null}
    async getPrevious(){const current=await this.toMemory();if(current!==this)return current.getPrevious();const previous=await this.neighbor(-1)??(this.previousUuid!=null?await this.tree?.loadUuid(this.previousUuid):null);return previous?await previous.toMemory():null}
    async getNext(){const current=await this.toMemory();if(current!==this)return current.getNext();const next=await this.neighbor(1)??(this.nextUuid!=null?await this.tree?.loadUuid(this.nextUuid):null);return next?await next.toMemory():null}
    get previous(){return this.getPrevious()}
    get next(){return this.getNext()}
    async neighbor(direction){
        let node=this,depth=0
        while(node.parent){
            const siblings=node.parent.branches, adjacent=siblings[siblings.indexOf(node)+direction]
            if(adjacent){
                let result=await this.tree.resolveChild(node.parent,siblings.indexOf(adjacent))
                for(let i=0;i<depth;i++)result=await this.tree.resolveChild(result,direction<0?result.branches.length-1:0)
                return result
            }
            node=node.parent;depth++
        }
        return null
    }
    neighborUuid(direction){
        let node=this,depth=0
        while(node.parent){
            const siblings=node.parent.branches,index=siblings.indexOf(node),adjacent=siblings[index+direction]
            if(adjacent){
                let ref=adjacent
                for(let i=0;i<depth;i++){
                    const children=ref.branches
                    if(!children?.length)break
                    ref=children[direction<0?children.length-1:0]
                }
                return ref?.uuid
            }
            node=node.parent;depth++
        }
        return undefined
    }
    getData(){
        if(this.onDisk)throw Error('Index must be loaded before serialization');const data={created:this.created,updated:this.updated,bytes:this.bytes,parent:this.parent?.getUuid()??this.parentUuid??null,previous:this.neighborUuid(-1)??this.previousUuid??null,next:this.neighborUuid(1)??this.nextUuid??null,length:this.length,firstValue:this.firstValue,lastValue:this.lastValue,firstUuid:this.firstUuid,lastUuid:this.lastUuid}
        if(this.branches)data.branches=this.branches.map(p=>this.tree.reference(p))
        else data.entries=this.entries.map(([value,entries])=>[value,entries.map(entry=>this.tree.serializeEntry?.(entry) ?? this.tree.local?.serialize(entry) ?? entry.uuid)])
        return data
    }
    reference(){return {uuid:this.getUuid(),length:this.length,firstValue:this.firstValue,lastValue:this.lastValue,firstUuid:this.firstUuid,lastUuid:this.lastUuid}}
    refreshBounds(creating = false, bounds = true){
        if (!creating) this.updated = { on: Date.now() }
        touchRevision(this)
        this.tree?.local?.dirty.add(this)
        if (bounds && this.branches) {
            const first = this.branches[0], last = this.branches[this.branches.length - 1]
            this.firstValue = first?.firstValue
            this.lastValue = last?.lastValue
            this.firstUuid = first?.firstUuid
            this.lastUuid = last?.lastUuid
        } else if (bounds) {
            const first = this.entries[0], last = this.entries[this.entries.length - 1]
            const firstEntry = first?.[1][0], lastEntries = last?.[1]
            const lastEntry = lastEntries?.[lastEntries.length - 1]
            this.firstValue = first?.[0]
            this.lastValue = last?.[0]
            this.firstUuid = firstEntry ? entryUuid(firstEntry) : undefined
            this.lastUuid = lastEntry ? entryUuid(lastEntry) : undefined
        }
        if (this.tree?.directory) this.tree.changedBranches.add(this)
    }
    refresh(creating = false){
        this.length=this.branches ? this.branches.reduce((n,p)=>n+p.length,0) : this.entries.reduce((n,g)=>n+g[1].length,0)
        this.refreshBounds(creating)
    }
}
const lastOf=p=>({value:p.lastValue,uuid:p.lastUuid})
const compareBranchEnd = (branch, entry) => compare(branch.lastValue, entry.value) || compare(branch.lastUuid, entryUuid(entry))
const compareBranchValue = (branch, value) => compare(branch.lastValue, value)
const compareGroupValue = (group, value) => compare(group[0], value)
const compareEntryUuid = (entry, uuid) => compare(entryUuid(entry), uuid)
function lookupEntry(node, value, uuid) {
    const group = node.entries[lower(node.entries, value, compareGroupValue)]
    if (!group || compare(group[0], value)) return undefined
    const entry = group[1][lower(group[1], uuid, compareEntryUuid)]
    return entry?.uuid === uuid ? entry : undefined
}
const firstOf=p=>({value:p.firstValue,uuid:p.firstUuid})
export class Branches {
    constructor(size=1024,local=null,key=null,leafSize=size,topBranchUuid,{independent=false}={}){if(size<2||leafSize<2)throw Error('index size');const hasTopBranch=topBranchUuid!==undefined&&topBranchUuid!==null;if(hasTopBranch&&!isStructuralId(topBranchUuid))throw new TypeError('Invalid structural identity');this.capacity={length:size,bytes:0};this.terminalLength=leafSize;this.local=local;this.key=key;this.topBranchUuid=topBranchUuid;this.topBranch=independent&&!hasTopBranch?undefined:new Branch(null,this,{uuid:hasTopBranch?topBranchUuid:0});this.initialized=!hasTopBranch;this.changedBranches=new Set();this.mutations=Promise.resolve()}
    enqueueMutation(callback){const operation=this.mutations.then(callback);this.mutations=operation.catch(()=>{});return operation}
    async initialize() {
        if (this.initialized) return this
        this.initializing ??= (async () => {
            const data = await this.local.readByUuid(this, this.topBranchUuid)
            if (data !== undefined) {
                this.topBranch.restore(data)
                this.initialized = true
                return this
            }
            const entries = await this.recoverRoot?.()
            if (entries === undefined) throw missingBranch(this.topBranchUuid, this.key)
            const missingTopBranch = this.topBranch
            this.local.remove(missingTopBranch)
            this.topBranch = new Branch(null, this, { uuid: missingTopBranch.uuid })
            try {
                this.initialized = true
                for (const [id, value] of entries) {
                    await this.insert(restoreIndexEntry(undefined, this.topBranch, value, id))
                }
                this.initialized = false
                this.persistRoot()
            } catch (error) {
                this.initialized = false
                for (const branch of this.local.values(this)) {
                    this.local.remove(branch)
                    this.local.dirty.delete(branch)
                }
                this.topBranch = missingTopBranch
                this.local.add(missingTopBranch)
                throw error
            }
            this.initialized = true
            return this
        })().finally(() => { this.initializing = undefined })
        return this.initializing
    }
    reference(index){return index instanceof Branch?index.reference():index}
    async resolveChild(parent,index){
        const ref=parent.branches[index]
        if(ref instanceof Branch)return ref.toMemory()
        if(!ref||!isStructuralId(ref.uuid))throw Error('Invalid child index reference')
        const data=await this.local?.readByUuid(this, ref.uuid)
        if (data === undefined) throw missingBranch(ref.uuid, this.key)
        if(parent.branches[index] instanceof Branch)return parent.branches[index].toMemory()
        const node=new Branch(parent,this,{uuid:ref.uuid})
        parent.branches[index]=node
        await node.restore(data)
        return node
    }
    async findUuid(id,node=this.topBranch){
        if (this.directory) {
            const resident = this.local?.get(this, id) ?? this.directory.terminals.get(id)
            return resident?.tree === this && !resident.onDisk ? resident : undefined
        }
        if(node.uuid===id)return node
        await node.toMemory()
        if(!node.branches)return undefined
        for(let i=0;i<node.branches.length;i++){
            const ref=node.branches[i]
            if (ref.uuid === id) return this.resolveChild(node, i)
            if(ref instanceof Branch&&ref.branches){const found=await this.findUuid(id,ref);if(found)return found}
        }
    }
    async findUuidDeep(id,node=this.topBranch){
        if (this.directory) {
            const resident = this.local?.get(this, id) ?? this.directory.terminals.get(id)
            return resident?.tree === this && !resident.onDisk ? resident : undefined
        }
        if(node.uuid===id)return await node.toMemory()
        node=await node.toMemory()
        if(!node.branches)return undefined
        for(let i=0;i<node.branches.length;i++){
            const ref=node.branches[i]
            if (ref.uuid === id) return this.resolveChild(node, i)
            const child=await this.resolveChild(node,i)
            const found=await this.findUuidDeep(id,child)
            if(found)return found
        }
    }
    async loadUuid(id){
        await this.initialize()
        const resident=await this.findUuid(id)
        if(resident)return resident
        if(!this.local)return undefined
        let data
        try{data=await this.local.readByUuid(this, id)}catch(error){if(error.code==='ENOENT'||error.name==='NotFoundError')return undefined;throw error}
        if(!data)return undefined
        const parent=data.parent!==undefined&&data.parent!==null
            ? (await this.findUuid(data.parent) ?? await this.loadUuid(data.parent)) : null
        const node=new Branch(parent,this,{uuid:id})
        if(parent?.branches){const index=parent.branches.findIndex(ref=>ref.uuid===id);if(index>=0)parent.branches[index]=node}
        await node.restore(data)
        return node
    }
    async locate(entry, node) {
        if (!this.initialized) await this.initialize()
        if (!node && this.directory) {
            node = await this.directory.locateTerminal(entry)
            if (!node) node = new Branch(null, this, { uuid: 0 })
        }
        node ??= this.topBranch
        if (node.onDisk) node = await node.toMemory()
        while (node.branches) {
            const at = Math.min(lower(node.branches, entry, compareBranchEnd), node.branches.length - 1)
            const child = node.branches[at]
            node = child instanceof Branch && !child.onDisk ? child : await this.resolveChild(node, at)
        }
        return node
    }
    lookupIn(node, value, uuid) {
        return node?.entries ? lookupEntry(node, value, uuid) : undefined
    }
    async lookup(value, uuid) {
        const entry = { value, uuid }
        if (this.directory) {
            const terminal = await this.directory.locateTerminal(entry)
            if (!terminal) return
            const node = await terminal.toMemory()
            return lookupEntry(node, value, uuid)
        }
        const resident = this.locateResident(entry)
        return lookupEntry(resident?.entries ? resident : await this.locate(entry), value, uuid)
    }
    lookupResident(value, uuid) {
        if (this.directory) return undefined
        const node = this.locateResident({ value, uuid })
        return node?.entries ? lookupEntry(node, value, uuid) : undefined
    }
    locateResident(entry,node=this.topBranch){
        if(!this.initialized||!node||node.onDisk)return
        while(node.branches){
            if(!node.branches.length)return node
            const at=Math.min(lower(node.branches,entry,compareBranchEnd),node.branches.length-1)
            node=node.branches[at]
            if(!(node instanceof Branch)||node.onDisk)return
        }
        return node.entries?node:undefined
    }
    insertAt(node,entry){
        const groups=node.entries
        const value=entry.value
        let i=0
        if(groups.length && compare(groups[0][0],value)<0){
            const end=compare(groups[groups.length-1][0],value)
            i=end<0 ? groups.length : end===0 ? groups.length-1 :
                lower(groups,value,compareGroupValue)
        }
        let group=groups[i]
        if(!group||compare(group[0],value)!==0){
            group=[value,[]]
            if(i===groups.length)groups.push(group)
            else groups.splice(i,0,group)
        }
        const entries=group[1],uuid=entryUuid(entry)
        let j=0
        if(entries.length && compareEntryUuid(entries[0],uuid)<0){
            const end=compareEntryUuid(entries[entries.length-1],uuid)
            j=end<0 ? entries.length : end===0 ? entries.length-1 :
                lower(entries,uuid,compareEntryUuid)
        }
        let added=true
        if(group[1][j]?.uuid===entry.uuid){
            if(group[1][j]===entry){entry.index=node;entry.tree=this;return}
            const old=group[1][j];old.index=null;old.releaseObject?.();group[1][j]=entry
            added=false
        }else if(j===entries.length)entries.push(entry)
        else entries.splice(j,0,entry)
        entry.index=node;entry.tree=this
        if(this.resolveLeaf||this.local?.resolveLeaf)entry.releaseObject?.()
        if(added){for(let branch=node;branch;branch=branch.parent)branch.length++;return this.refreshInserted(node)}
        return this.refresh(node)
    }
    insert(entry,start){
        if(this.directory)return this.enqueueMutation(()=>this.insertNow(entry,start))
        return this.insertNow(entry,start)
    }
    insertNow(entry,start){
        if (!start && this.directory && this.initialized) {
            const terminal = this.directory.locateTerminal(entry)
            if (terminal?.then)
                return terminal.then(node => this.insertAt(node ?? new Branch(null, this, { uuid: 0 }), entry))
            return this.insertAt(terminal ?? new Branch(null, this, { uuid: 0 }), entry)
        }
        if (!start && this.directory) return this.locate(entry).then(node => this.insertAt(node, entry))
        const node=this.locateResident(entry,start??this.topBranch)
        if(node)return this.insertAt(node,entry)
        return this.locate(entry,start).then(node=>this.insertAt(node,entry))
    }
    insertMany(entries){
        const insert = async () => {
            for(const entry of entries){
                const result=this.insertNow(entry)
                if(result?.then)await result
            }
            return entries.length
        }
        return this.directory ? this.enqueueMutation(insert) : insert()
    }
    exceedsCapacity(node, count, capacity) {
        return count > capacity || (count > (node.branches ? 2 : 1) && this.capacity.bytes > 0 && node.bytes >= this.capacity.bytes)
    }
    async refreshInserted(node){
        if (this.directory && !node.parent && !node.branches) {
            node.refreshBounds()
            if (this.exceedsCapacity(node, node.length, this.terminalLength))
                return this.finishInserted(node, true)
            if (this.changedBranches.size === 1 &&
                this.changedBranches.has(node) &&
                this.directory.maximum !== undefined &&
                this.directory.refreshTerminal(node)) {
                await this.directory.refreshMinimumIfDirty?.()
                if (compare(node.lastValue, this.directory.maximum) > 0)
                    this.directory.maximum = node.lastValue
                return
            }
            return this.onBranchesChanged?.()
        }
        return this.finishInserted(node)
    }
    async finishInserted(node, refreshed = false){
        while(node){
            if (!refreshed) node.refreshBounds()
            const count=node.branches?.length??node.length
            const capacity=node.branches?this.capacity.length:this.terminalLength
            if(this.exceedsCapacity(node,count,capacity))await this.split(node)
            node=node.parent
            refreshed=false
        }
        await this.onBranchesChanged?.()
    }
    async refresh(node){
        while (node) {
            node.refresh()
            const count = node.branches?.length ?? node.length
            const capacity = node.branches ? this.capacity.length : this.terminalLength
            if (this.exceedsCapacity(node, count, capacity)) await this.split(node)
            node = node.parent
        }
        await this.onBranchesChanged?.()
    }
    async split(node){
        const root = node === this.topBranch && !node.parent
        if (!node.parent && !root && !(this.directory && !node.branches))
            throw Error('Cannot split a detached index branch')
        const right=new Branch(node.parent,this)
        if(node.branches){
            const cut=Math.ceil(node.branches.length/2)
            for(let i=cut;i<node.branches.length;i++)await this.resolveChild(node,i)
            right.branches=node.branches.splice(cut);delete right.entries
            for(const p of right.branches){p.parent=right;p.parentUuid=right.uuid;p.refreshBounds()}
        }
        else {
            const cut=Math.ceil(node.length/2);let count=0,i=0
            while(count+node.entries[i][1].length<cut)count+=node.entries[i++][1].length
            const group=node.entries[i],offset=cut-count
            right.entries=node.entries.splice(i+1)
            if(offset<group[1].length)right.entries.unshift([group[0],group[1].splice(offset)])
            for(const [,entries] of right.entries)for(const entry of entries)entry.index=right
        }
        node.bytes = undefined
        node.refresh();right.refresh()
        if (!node.branches && this.directory) {
            await this.directory.updateTerminal(node)
            await this.directory.updateTerminal(right)
            node.parent = right.parent = null
            node.parentUuid = right.parentUuid = null
            return
        }
        if(root){
            const left = new Branch(node, this)
            if (node.branches) {
                for (let i = 0; i < node.branches.length; i++) {
                    const child = await this.resolveChild(node, i)
                    child.parent = left
                    child.parentUuid = left.uuid
                    child.refreshBounds()
                }
                left.branches = node.branches
                delete left.entries
            } else {
                left.entries = node.entries
                for (const [, entries] of left.entries) for (const entry of entries) entry.index = left
            }
            left.length = node.length
            left.firstValue = node.firstValue
            left.lastValue = node.lastValue
            left.firstUuid = node.firstUuid
            left.lastUuid = node.lastUuid
            left.refreshBounds()

            node.branches = [left, right]
            delete node.entries
            left.parent = right.parent = node
            left.parentUuid = right.parentUuid = node.uuid
            node.refresh()
        }
        else {right.parent.branches.splice(right.parent.branches.indexOf(node)+1,0,right);right.parentUuid=right.parent.uuid}
    }
    remove(entry){
        if(this.directory)return this.enqueueMutation(()=>this.removeNow(entry))
        return this.removeNow(entry)
    }
    removeMatching(node, uuid, values){
        const remove = () => this.removeMatchingNow(node, uuid, values)
        return this.directory?this.enqueueMutation(remove):remove()
    }
    removeMatchingMany(entries){
        const remove = async () => {
            const results = []
            for(const {node, uuid, values} of entries)
                results.push(await this.removeMatchingNow(node, uuid, values))
            return results
        }
        return this.directory ? this.enqueueMutation(remove) : remove()
    }
    async removeMatchingNow(node, uuid, values){
        if(node.onDisk)node=await node.toMemory()
        for(const value of values){
            const i=lower(node.entries,value,compareGroupValue),group=node.entries[i]
            if(!group||compare(group[0],value))continue
            const j=lower(group[1],uuid,compareEntryUuid),entry=group[1][j]
            if(entry?.uuid!==uuid)continue
            entry.value=value
            await this.removeAt(node,i,j,entry)
            return true
        }
        for(let i=0;i<node.entries.length;i++){
            const [value,entries]=node.entries[i]
            const j=entries.findIndex(entry=>entry.uuid===uuid)
            if(j<0)continue
            const entry=entries[j]
            entry.value=value
            await this.removeAt(node,i,j,entry)
            return true
        }
        return false
    }
    async removeNow(entry){
        const node=entry.index.onDisk ? await entry.index.toMemory() : entry.index
        const i=lower(node.entries,entry.value,compareGroupValue),group=node.entries[i]
        const j=lower(group[1],entryUuid(entry),compareEntryUuid);if(group[1][j]!==entry)throw Error('missing index entry')
        return this.removeAt(node,i,j,entry)
    }
    async removeAt(node,i,j,entry){
        const group=node.entries[i]
        const bounds = (i === 0 && j === 0) ||
            (i === node.entries.length - 1 && j === group[1].length - 1)
        group[1].splice(j,1);if(!group[1].length)node.entries.splice(i,1);entry.index=null
        if (this.directory) {
            node.length--
            node.refreshBounds(false, bounds)
            if (!node.length) {
                await this.directory.updateTerminal(node, false)
            } else if (this.changedBranches.size === 1 &&
                this.changedBranches.has(node)) {
                await this.directory.updateTerminal(node)
                return
            }
            await this.onBranchesChanged?.()
            return
        }
        let p=node
        while(p){p.refresh();const parent=p.parent;if(!p.length&&parent){parent.branches.splice(parent.branches.indexOf(p),1);await this.local?.discard(p);if(this.directory)this.changedBranches.add(p);if(!p.branches&&this.directory)await this.directory.updateTerminal(p, false);p.parent=null;p.parentUuid=null}p=parent}
        if(!this.topBranch.length && this.topBranch.branches){
            this.topBranch.branches = undefined
            this.topBranch.entries = []
            this.topBranch.refresh()
        }
        await this.onBranchesChanged?.()
    }
    async move(entry,value,write){
        if (this.directory) {
            return this.enqueueMutation(async () => {
                await this.removeNow(entry)
                await write()
                return this.insertNow(entry)
            })
        }
        let start=entry.index;const target={value,uuid:entry.uuid}
        await start.toMemory()
        while(start.parent&&(order(target,firstOf(start))<0||order(target,lastOf(start))>0))start=start.parent
        await this.remove(entry);await write();if(!start.length||(!start.parent&&start!==this.topBranch))start=this.topBranch
        await this.insert(entry,start)
    }
    async *scan(min, max, node) {
        if (!this.initialized) await this.initialize()
        if (!node && this.directory) {
            for await (const reference of this.directory.select(min, max)) {
                const terminal = await this.directory.resolveTerminal(reference)
                if (terminal) yield* this.scan(min, max, terminal)
            }
            return
        }
        node ??= this.topBranch
        let stack
        while (node) {
            if (node.onDisk) node = await node.toMemory()
            if (node.length &&
                (min === undefined || compare(node.lastValue, min) >= 0) &&
                (max === undefined || compare(node.firstValue, max) <= 0)) {
                if (node.branches) {
                    stack ??= []
                    const next = min === undefined ? 0 : lower(node.branches, min, compareBranchValue)
                    stack.push({ parent: node, next })
                } else {
                    const start = min === undefined ? 0 : lower(node.entries, min, compareGroupValue)
                    for (let i = start; i < node.entries.length; i++) {
                        const [value, entries] = node.entries[i]
                        if (max !== undefined && compare(value, max) > 0) break
                        for (const entry of entries) yield entry
                    }
                }
            }
            node = undefined
            // Descend only as the caller consumes results. Unvisited branches
            // keep their disk references when a range stops or the caller returns.
            while (stack?.length) {
                const frame = stack[stack.length - 1]
                const { parent, next } = frame
                const child = parent.branches[next]
                if (!child || max !== undefined && compare(child.firstValue, max) > 0) {
                    stack.pop()
                    continue
                }
                frame.next++
                node = child instanceof Branch && !child.onDisk ? child : await this.resolveChild(parent, next)
                break
            }
        }
    }
}

export class BranchStorage {
    constructor(persistence, resolve, { resolveLeaf, referenceLeaf, kind = 'branch', serializeEntry, restoreEntry } = {}) {
        this.persistence = persistence
        this.kind = kind
        this.serializeEntry = serializeEntry
        this.restoreEntry = restoreEntry
        this.resolve = resolve
        this.referenceLeaf = referenceLeaf
        this.resolveLeaf = resolveLeaf
        this.resident = new Map()
        this.dirty = new Set()
        this.pendingDiscards = new Map()
        this.reads = 0
    }

    get residentCount() { return [...this.resident.values()].reduce((count, branches) => count + branches.size, 0) }

    get(tree, id) { return this.resident.get(tree)?.get(id) }

    *values(tree) {
        if (tree !== undefined && tree !== null) { yield* this.resident.get(tree)?.values() ?? []; return }
        for (const branches of this.resident.values()) yield* branches.values()
    }

    isDiscarded(tree, id) { return this.pendingDiscards.get(tree)?.has(id) ?? false }

    add(index) {
        const tree = index.tree
        const discards = this.pendingDiscards.get(tree)
        discards?.delete(index.uuid)
        if (discards && !discards.size) this.pendingDiscards.delete(tree)
        let branches = this.resident.get(tree)
        if (!branches) this.resident.set(tree, branches = new Map())
        branches.set(index.uuid, index)
    }

    remove(index) {
        const branches = this.resident.get(index.tree)
        if (branches?.get(index.uuid) === index) {
            branches.delete(index.uuid)
            if (!branches.size) this.resident.delete(index.tree)
        }
    }

    serialize(entry) { return this.serializeEntry ? this.serializeEntry(entry) : entry.uuid }

    restore(id, index, value) {
        if (index.tree.restoreEntry) return index.tree.restoreEntry(id, index, value)
        if (this.restoreEntry) return this.restoreEntry(id, index, value)
        if (this.resolveLeaf) return restoreIndexEntry(this.referenceLeaf(id), index, value, id)
        return this.resolve(id, index.tree.key)
    }

    takeChanges(tree) {
        const changes = []
        const scoped = tree !== undefined && tree !== null
        if (!scoped) {
            for (const [owner, discards] of this.pendingDiscards)
                for (const [uuid, resource] of discards) changes.push({ uuid, operation: 'delete', ...resource })
            this.pendingDiscards.clear()
        }
        for (const index of this.dirty) {
            if (scoped && index.tree !== tree) continue
            this.dirty.delete(index)
            if (this.get(index.tree, index.uuid) !== index) continue
            changes.push({ uuid: index.uuid, operation: 'write', kind: index.tree.kind ?? this.kind,
                key: index.tree.key, revision: index[revision], data: index })
        }
        return changes
    }

    read(index) { return this.readByUuid(index.tree, index.uuid) }

    async readByUuid(tree, id) {
        if (this.isDiscarded(tree, id)) return undefined
        const data = await this.persistence({ operation: 'read', kind: tree.kind ?? this.kind, key: tree.key, uuid: id })
        this.reads++
        return data ?? undefined
    }

    discard(index) {
        this.remove(index)
        this.dirty.delete(index)
        let discards = this.pendingDiscards.get(index.tree)
        if (!discards) this.pendingDiscards.set(index.tree, discards = new Map())
        discards.set(index.uuid, { kind: index.tree.kind ?? this.kind, key: index.tree.key })
        index.onDisk = false
    }
}
