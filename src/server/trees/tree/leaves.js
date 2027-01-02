import {getValueFromObject, uuid, createUpdate} from '@cocreate/utils'
import { binaryReferences, isBinaryReference } from '../binary.js'
const LEAF_REFERENCE = Symbol('leafReference')
const BYTES = Symbol('leafBytes')
const EVALUATE = Symbol('evaluate')
const RESTORE=Symbol('restoreIndexes')
const INDEX=Symbol('index'), ATTACH=Symbol('attach'), STRUCTURAL=Symbol('structural'), DEFER=Symbol('defer'), SNAPSHOT=Symbol('snapshot')
const scalar = value => {
    const kind = typeof value
    return value === null || kind === 'string' || kind === 'number' || kind === 'boolean'
}
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype'])
const maybeUnsafePath = /__proto__|constructor|prototype/
const updateMarkers=new Set(['$set','$inc','$unset','$delete','$rename','$push','$each','$splice','$slice','$pop','$shift','$addToSet','$pull'])
const expressionString = /^\$evaluate\([\s\S]*\)$/
export const type=v=>v===null?'null':Array.isArray(v)?'array':typeof v
export const get=getValueFromObject
function dataValue(object,key){
    const descriptor=Object.getOwnPropertyDescriptor(object,key)
    if(!descriptor || !Object.hasOwn(descriptor,'value'))throw Error('unsupported accessor')
    return descriptor.value
}
function pruneUndefined(object){
    for(const key of Object.keys(object)){
        const value=dataValue(object,key)
        if(value===undefined){delete object[key];continue}
        if(value!==null&&typeof value==='object')pruneUndefined(value)
    }
}
const emptyArray = Object.freeze([]), emptyObject = Object.freeze({})
export const indexValue = value => value && typeof value === 'object'
    ? Object.keys(value).length ? structuredClone(value) : Array.isArray(value) ? emptyArray : emptyObject
    : value

// Index scalar paths and empty containers in one traversal. Empty containers
// need their own type buckets so presence, coercion and sorting stay exact.
// undefined is trusted data; false marks incoming data without resources;
// a normalization result authorizes only its own object's extracted resources.
export function indexValues(object, prefix = '', evaluate, incomingBinaries, referenceCollector) {
    const incoming = incomingBinaries !== undefined
    let binaryReferences
    if (incoming && incomingBinaries !== false) {
        if (incomingBinaries?.object !== object || !Array.isArray(incomingBinaries.binaries))
            throw new TypeError('invalid incoming binary normalization')
        if (incomingBinaries.binaries.length) {
            binaryReferences = new Map(incomingBinaries.binaries.map(({ uuid }) => [uuid, false]))
            if (binaryReferences.size !== incomingBinaries.binaries.length)
                throw new TypeError('duplicate incoming binary reference')
        }
    }
    const values = new Map()
    const visit = (value, path, expression = false) => {
        if (value === undefined) return
        if (value !== null && typeof value === 'object') {
            const keys = Object.keys(value)
            if (isBinaryReference(value, keys)) {
                if (referenceCollector) {
                    referenceCollector.references ??= new Set()
                    referenceCollector.references.add(Object.getOwnPropertyDescriptor(value, '$binary').value)
                }
                if (incoming) {
                    const id = Object.getOwnPropertyDescriptor(value, '$binary').value
                    if (!binaryReferences?.has(id)) throw new TypeError('unauthorized persistent binary reference')
                    binaryReferences.set(id, true)
                }
                return
            }
            const array = Array.isArray(value)
            if (!expression && path && !array && keys.length === 1 && keys[0] === '$evaluate') {
                const descriptor = Object.getOwnPropertyDescriptor(value, '$evaluate')
                if (descriptor && Object.hasOwn(descriptor, 'value')) {
                    evaluate?.push(path)
                    visit(descriptor.value, `${path}.$evaluate`, true)
                    values.set(path, value)
                    return
                }
            }
            if (keys.length) {
                for (const key of keys) {
                    if (incoming && key === '$binary') throw new TypeError('invalid persistent binary reference')
                    visit(dataValue(value,key), array ? `${path}[${key}]` : path ? `${path}.${key}` : key, expression)
                }
                return
            }
            if (incoming && Object.hasOwn(value, '$binary')) throw new TypeError('invalid persistent binary reference')
            if (!array && Object.getPrototypeOf(value) !== Object.prototype) throw Error('unsupported value')
            value = array ? emptyArray : emptyObject
        } else if (!scalar(value) || typeof value === 'number' && !Number.isFinite(value)) throw Error('unsupported value')
        if (!path) return
        // Only interpret the path syntax when a prohibited segment is possible.
        if (maybeUnsafePath.test(path) && path.replace(/\[\d+\]/g, '.0').split('.').some(key => unsafeKeys.has(key)))
            throw Error('unsupported key')
        if (expression) return
        if (evaluate && typeof value === 'string' && expressionString.test(value)) evaluate.push(path)
        values.set(path, value)
    }
    visit(object, prefix)
    if (binaryReferences) for (const used of binaryReferences.values())
        if (!used) throw new TypeError('normalized binary reference is missing')
    return values
}
const paths = indexValues
export function setEvaluationPaths(object, paths) {
    const unique = [...new Set(paths)]
    if (unique.length) object[EVALUATE] = unique
    else delete object[EVALUATE]
}
export function getEvaluationPaths(object) { return object?.[EVALUATE] }

function scalarUpdateTargets(object,patch){
    const targets=[]
    for(const [key,value] of Object.entries(patch)){
        let path=key
        if(key.startsWith('$')){
            const dot=key.indexOf('.')
            const operator=key.slice(0,dot)
            if(dot<0||!['$set','$inc','$unset','$delete'].includes(operator))return
            path=key.slice(dot+1)
            if(operator==='$inc'&&(typeof value!=='number'||!Number.isFinite(value)))return
            if(operator==='$set'&&value!==null&&typeof value==='object')return
        } else if((value!==null&&typeof value==='object')||(typeof value==='string'&&updateMarkers.has(value)))return
        if(value!==undefined&&value!==null&&!['string','number','boolean'].includes(typeof value))return
        if(typeof value==='number'&&!Number.isFinite(value))return
        const parts=path.replace(/\[(\d+)\]/g,'.$1').split('.')
        if(parts.some(part=>!part||['__proto__','constructor','prototype'].includes(part)))return
        let parent=object
        for(let i=0;i<parts.length-1;i++){
            const child=parent[parts[i]]
            const next=parts[i+1]
            if (child && typeof child === 'object' && !Array.isArray(child) &&
                (next === '$evaluate' || Object.hasOwn(child, '$evaluate'))) {
                parts.length=i+1
                break
            }
            const needsArray=/^(0|[1-9]\d*)$/.test(next)&&Number(next)<2**32-1
            if(child===null||typeof child!=='object'||(needsArray&&!Array.isArray(child))||
                (!Object.hasOwn(child,next)&&!Object.keys(child).length)){
                // Replacing an indexed parent also changes the parent entry.
                parts.length=i+1
                break
            }
            parent=child
        }
        targets.push(parts.map(part=>/^\d+$/.test(part)?`[${part}]`:part).reduce((out,part)=>part[0]==='['?out+part:out?`${out}.${part}`:part,''))
    }
    targets.sort((a,b)=>a.length-b.length)
    return [...new Set(targets.filter((path,index)=>!targets.slice(0,index).some(parent=>path.startsWith(parent+'.')||path.startsWith(parent+'['))))]
}
export const sameIndexValue = (a,b) => Object.is(a,b) ||
    (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' &&
        JSON.stringify(a) === JSON.stringify(b))
function sameValues(before, after) {
    if (before.size !== after.size) return false
    for (const [key, value] of before) if (!after.has(key) || !sameIndexValue(value, after.get(key))) return false
    return true
}
function overlapsPath(key,target){
    const normalized=key.replace(/\[(\d+)\]/g,'.$1')
    const prefix=target.replace(/\[(\d+)\]/g,'.$1')
    return normalized===prefix||normalized.startsWith(prefix+'.')
}
function valuesAtTargets(object, targets, evaluate, referenceCollector) {
    const result = new Map()
    for (const target of targets) {
        const value = get(object, target)
        if (value === undefined) continue
        for (const [key, child] of indexValues(value, target, evaluate, undefined, referenceCollector)) result.set(key, child)
    }
    return result
}

function assertStructuralNameUnchanged(object, patch) {
    if (!object[STRUCTURAL]) return patch
    const candidate = structuredClone(object)
    if (createUpdate(candidate, structuredClone(patch)) !== false && candidate.name !== object.name)
        throw Error('Seed rename not supported yet')
    if (Object.hasOwn(patch, 'name')) {
        const { name, ...update } = patch
        return update
    }
    return patch
}

export function* residentIndexEntries(object) {
    for (const entry of Object.values(object[INDEX])) {
        if (entry instanceof Entry) yield entry
    }
}

export function hasIndexEntry(object, key) { return object[INDEX]?.[key] instanceof Entry }

export function restoreIndexEntry(object, index, value, id) {
    const key = index.tree.key
    const slot = object?.[INDEX]?.[key]
    if (slot instanceof Entry && slot.uuid === object?.uuid) {
        slot.value = value
        slot.index = index
        slot.tree = index.tree
        slot.releaseObject()
        return slot
    }
    if (slot) return
    const entry = new Entry(object, key, object?.uuid ?? id, value)
    entry.index = index
    entry.tree = index.tree
    if (object) object[INDEX][key] = entry
    entry.releaseObject()
    return entry
}

class Entry {
    constructor(object,key,id=object?.uuid,value=object?get(object,key):undefined){this.uuid=id;this.leaf=object;this.key=key;this._value=indexValue(value);this.index=null;this.tree=null}
    get object(){
        const object=this.leaf??this.tree?.resolveLeaf?.(this.uuid)??this.tree?.local?.resolveLeaf?.(this.uuid)
        if(object&&object[INDEX])object[INDEX][this.key]=this
        return object
    }
    get value(){return Object.hasOwn(this,SNAPSHOT)?this[SNAPSHOT]:this._value}
    set value(value){this._value=indexValue(value)}
    releaseObject(){this.leaf=null}
    getValue(){return this.value}
    async insert(tree){await tree.insert(this);return this}
    async setValue(value){return await (await this.object).setValue(this.key,value)}
    async delete(){return await (await this.object).delete(this.key)}
}
const prototype=Object.create(Object.prototype)
Object.defineProperties(prototype,{
    getUuid:{value(){return this.uuid}},
    setBytes:{value:function(bytes){this[BYTES]=bytes}},
    getData:{value:function(){return {object:this,bytes:this[BYTES],evaluate:this[EVALUATE]}}},
    toMemory:{value:async function(){
        const reference = this[LEAF_REFERENCE]
        return reference?.object === this ? await reference.leaves.hydrate(reference) : this
    }},
    getIndex:{value:async function(key){
        const current=await this.toMemory();if(current!==this)return await current.getIndex(key)
        if (this[RESTORE]) await this[RESTORE](key === undefined ? undefined : [key])
        return key === undefined ? this[INDEX] : this[INDEX][key]
    }},
    getValue:{value:async function(key){const current=await this.toMemory();if(current!==this)return await current.getValue(key);return get(this,key)}},
    setValue:{value:async function(key,value,origin){
        const current=await this.toMemory();if(current!==this)return await current.setValue(key,value,origin)
        if(await this[Symbol.for("cocreate.isLiveLeaf")]?.()===false)throw Error("Leaf not found")
        if(['uuid','parent','_tree'].includes(key)||this[STRUCTURAL]&&key==='name')throw Error(`immutable ${key}`);if(!scalar(value)||typeof value==='number'&&!Number.isFinite(value))throw Error('scalar update required')
        const parts=key.replace(/\[(\d+)\]/g,'.$1').split('.');if(parts.some(k=>!k||['__proto__','constructor','prototype'].includes(k)))throw Error('invalid path')
        const parent=parts.length===1?this:get(this,parts.slice(0,-1).join('.')), property=parts.at(-1)
        if(!parent||typeof parent!=='object'||(parent===this&&property in prototype)||Object.hasOwn(parent,property)&&!scalar(parent[property]))throw Error('unsupported path')
        if (Object.is(get(this,key), value)) return this
        return await updateLeaf(this, { ['$set.' + key]: value }, origin)
    }},
    delete:{value:async function(key,origin){
        const current=await this.toMemory()
        if(current!==this)return await current.delete(key,origin)
        if(key===undefined)return await this[Symbol.for("cocreate.deleteLeaf")]()
        if(await this[Symbol.for("cocreate.isLiveLeaf")]?.()===false)throw Error("Leaf not found")
        if(['uuid','parent','_tree'].includes(key)||this[STRUCTURAL]&&key==='name')throw Error(`immutable ${key}`)
        if(get(this,key)===undefined)return false
        await updateLeaf(this, { ['$unset.' + key]: true }, origin)
        return true
    }}
})
export function createLeaf(object, structural = false){
    if(Object.getPrototypeOf(object)!==Object.prototype)throw Error('plain object required')
    for(const key of ['getValue','setValue','getIndex','delete','toMemory','getUuid','getData','setBytes'])if(Object.hasOwn(object,key))throw Error('reserved key')
    object.uuid??=uuid();if(typeof object.uuid!=='string'||!object.uuid)throw Error('invalid uuid')
    Object.defineProperty(object,'uuid',{writable:false,configurable:false,enumerable:true,value:object.uuid})
    for(const key of structural?['parent','_tree','name']:['parent','_tree'])if(Object.hasOwn(object,key))Object.defineProperty(object,key,{writable:false,configurable:false,enumerable:true,value:object[key]})
    const index=Object.create(null)
    Object.defineProperties(object,{[STRUCTURAL]:{value:structural},[INDEX]:{value:index},[ATTACH]:{value:null,writable:true}});Object.setPrototypeOf(object,prototype);return object
}
export async function attach(object,insert){object[ATTACH]=insert;for(const entry of residentIndexEntries(object))await insert(entry)}
export function initializeLeaf(object,insert){object[ATTACH]=insert;return object}

export async function removeIndexedEntry(entry){
    const tree=entry.tree
    if(!tree||typeof entry.key!=='string')return false
    const removeFrom=async node=>{
        const values=new Set([entry._value,entry.value])
        if(!await tree.removeMatching(node,entry.uuid,values))return false
        entry.index=null
        return true
    }
    if(entry.index&&await removeFrom(entry.index))return true
    for(const value of new Set([entry.value,entry._value])){
        const node=await tree.locate({value,uuid:entry.uuid})
        if(await removeFrom(node))return true
    }
    return false
}

export async function removeIndexedEntries(entries){
    const batches=new Map()
    for(const entry of entries){
        const tree=entry.tree
        if(!tree||typeof entry.key!=='string')continue
        if(!entry.index){
            await removeIndexedEntry(entry)
            continue
        }
        let batch=batches.get(tree)
        if(!batch)batches.set(tree,batch=[])
        const values=new Set([entry._value,entry.value])
        batch.push({entry,node:entry.index,uuid:entry.uuid,values})
    }
    for(const [tree,batch] of batches){
        const results=await tree.removeMatchingMany(batch)
        for(let i=0;i<batch.length;i++){
            const {entry}=batch[i]
            if(results[i])entry.index=null
            else await removeIndexedEntry(entry)
        }
    }
}

export function deferLeaf(object,handler){
    if(object[DEFER])return undefined
    Object.defineProperty(object,DEFER,{value:handler,configurable:true})
    return()=>delete object[DEFER]
}
export async function reconcileLeaf(object,insert,changedPaths,initialValues){
    const selective = changedPaths instanceof Set
    const index=object[INDEX]
    if(!selective&&!Object.keys(index).length){
        pruneUndefined(object)
        const evaluated=[]
        const values=initialValues ?? paths(object, '', evaluated)
        for(const [key,value] of values)if(key!=='uuid')index[key]=new Entry(object,key,object.uuid,value)
        if (!initialValues) setEvaluationPaths(object, evaluated)
        object[ATTACH]=insert
        for(const entry of residentIndexEntries(object)){const result=insert(entry);if(result?.then)await result}
        return
    }
    if(!selective)pruneUndefined(object)
    const evaluated = selective ? object[EVALUATE] ?? [] : []
    const after=selective?new Map():(initialValues ?? paths(object, '', evaluated))
    if (!selective && !initialValues) setEvaluationPaths(object, evaluated)
    if(selective)for(const key of changedPaths){
        if(evaluated.some(path=>overlapsPath(key,path)&&!overlapsPath(path,key)))continue
        const value=get(object,key)
        if(value===undefined)continue
        const values=paths(value,key)
        if(values.has(key))after.set(key,values.get(key))
    }
    const keys=selective?changedPaths:new Set(Object.keys(index))
    if(!selective)for(const key of after.keys())keys.add(key)
    for(const key of keys){
        const entry=index[key]
        if(!entry)continue
        const exists=after.has(key)
        const value=after.get(key)
        if(entry?.tree&&(!exists||!sameIndexValue(entry.value,value)))await removeIndexedEntry(entry)
        delete entry[SNAPSHOT]
        if(exists)entry.value=value
        if(!exists)delete index[key]
    }
    for(const key of keys)if(key!=='uuid'&&!index[key]){
        if(after.has(key))index[key]=new Entry(object,key,object.uuid,after.get(key))
    }
    object[ATTACH]=insert
    if(selective){
        for(const key of keys){const entry=index[key];if(entry instanceof Entry&&!entry.index){const result=insert(entry);if(result?.then)await result}}
    } else for(const entry of residentIndexEntries(object))if(!entry.index){const result=insert(entry);if(result?.then)await result}
}
// Include modification metadata in the same index mutation as the document.
function stampUpdate(object, origin) {
    const previous = object.updated
    object.updated = {
        ...(previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}),
        on: Date.now()
    }
    if (origin?.by != null) object.updated.by = origin.by
    else delete object.updated.by
}
function addMetadataChanges(object, before, after, changed, origin, reconciliation) {
    if (reconciliation?.timestamp !== undefined) return
    stampUpdate(object, origin)
    for (const key of [...after.keys()]) if (overlapsPath(key, 'updated')) after.delete(key)
    const evaluated = []
    for (const [key, value] of valuesAtTargets(object, ['updated'], evaluated)) after.set(key, value)
    setEvaluationPaths(object, [...(object[EVALUATE] ?? []).filter(path => !overlapsPath(path, 'updated')), ...evaluated])
    for (const key of new Set([...before.keys(), ...after.keys()])) {
        if (overlapsPath(key, 'updated') && (!sameIndexValue(before.get(key), after.get(key)) || before.has(key) !== after.has(key)) && !changed.includes(key)) changed.push(key)
    }
}
async function updateScalarLeaf(object,patch,targets,origin,reconciliation){
    const identity={uuid:object.uuid,parent:object.parent,_tree:object._tree,name:object.name}
    for(const path of targets){
        const first=path.split(/[.[]/,1)[0]
        if(['uuid','parent','_tree'].includes(first))throw Error('immutable identity')
    }
    targets = [...new Set([...targets, 'updated'])]
    if (object[RESTORE]) await object[RESTORE]([...valuesAtTargets(object, targets).keys()])
    const index=object[INDEX],before=new Map()
    for(const key of Object.keys(index))if(targets.some(target=>overlapsPath(key,target))){
        const entry=await object.getIndex(key)
        if(entry)before.set(key,entry.value)
    }
    const touchesBinaryMarker = targets.some(target => target.includes('$binary'))
    const previousReferenceCollector = touchesBinaryMarker ? undefined : {}
    const current = valuesAtTargets(object, targets, undefined, previousReferenceCollector)
    for (const [key,value] of current) current.set(key,indexValue(value))
    const previousBinaryReferences = touchesBinaryMarker
        ? binaryReferences(object) : previousReferenceCollector.references
    if(createUpdate(object,patch)===false)throw Error('Invalid update')
    let binaryDeletes
    if (previousBinaryReferences?.size) {
        const currentBinaryReferences = binaryReferences(object)
        for (const uuid of previousBinaryReferences) if (!currentBinaryReferences?.has(uuid))
            (binaryDeletes ??= new Set()).add(uuid)
    }
    if(object[STRUCTURAL]&&object.name!==identity.name)throw Error('Seed rename not supported yet')
    if(object.uuid!==identity.uuid||object.parent!==identity.parent||object._tree!==identity._tree)throw Error('immutable identity')
    const evaluated=[]
    const after=valuesAtTargets(object,targets,evaluated),candidates=new Set([...before.keys(),...after.keys()]),changed=[]
    setEvaluationPaths(object, [
        ...(object[EVALUATE] ?? []).filter(path => !targets.some(target => overlapsPath(path, target))),
        ...evaluated
    ])
    if (sameValues(current, after) && !binaryDeletes?.size) return object
    for(const key of candidates)if(!sameIndexValue(before.get(key),after.get(key))||before.has(key)!==after.has(key))changed.push(key)
    addMetadataChanges(object, before, after, changed, origin, reconciliation)

    if(object[DEFER]){
        for(const key of changed){const entry=index[key];if(entry?.index&&!Object.hasOwn(entry,SNAPSHOT))entry[SNAPSHOT]=before.get(key)}
        object[DEFER].queue(object,changed,origin,undefined,binaryDeletes)
        return object
    }
    const reinsert=[]
    for(const key of changed){
        let entry=index[key]
        if(entry){entry=await object.getIndex(key);if(entry.index)await entry.tree.remove(entry)}
        if(!after.has(key))delete index[key]
        else {entry??=(index[key]=new Entry(object,key));entry.value=after.get(key);reinsert.push(entry)}
    }
    for(const entry of reinsert)await object[ATTACH]?.(entry)
    return object
}
export async function updateLeaf(object,patch,origin,reconciliation,binaryChanged=false){
    if(await object[Symbol.for("cocreate.isLiveLeaf")]?.()===false)throw Error("Leaf not found")
    patch = assertStructuralNameUnchanged(object, patch)
    const targets=scalarUpdateTargets(object,patch)
    if(targets)return await updateScalarLeaf(object,patch,targets,origin,reconciliation)
    await object.getIndex()
    const identity = { uuid: object.uuid, parent: object.parent, _tree: object._tree, name: object.name }
    for (const [key, value] of Object.entries(patch)) {
        const dot = key.indexOf('.')
        const operator = key.startsWith('$') ? (dot < 0 ? key : key.slice(0, dot)) : undefined
        const paths = !operator ? [key]
            : dot >= 0 ? [key.slice(dot + 1)]
            : value && typeof value === 'object' ? Object.keys(value) : []
        if (operator === '$rename') {
            const destinations = dot >= 0 ? [value] : paths.map(path => value[path])
            for (const destination of destinations) if (typeof destination === 'string') paths.push(destination)
        }
        for (const path of paths) {
            const first=path.replace(/\[(\d+)\]/g,'.$1').split('.')[0]
            if(['uuid','parent','_tree'].includes(first))throw Error('immutable identity')
        }
    }
    const previousReferenceCollector = {}
    const current = paths(object, '', undefined, undefined, previousReferenceCollector)
    for (const [key,value] of current) current.set(key,indexValue(value))
    const previousBinaryReferences = previousReferenceCollector.references
    if(createUpdate(object,patch)===false)throw Error('Invalid update')
    if(object[STRUCTURAL]&&object.name!==identity.name)throw Error("Seed rename not supported yet")
    if(object.uuid!==identity.uuid||object.parent!==identity.parent||object._tree!==identity._tree)throw Error('immutable identity')
    pruneUndefined(object)
    const evaluated=[]
    const currentReferenceCollector = previousBinaryReferences?.size ? {} : undefined
    const after=paths(object, '', evaluated, undefined, currentReferenceCollector),index=object[INDEX],changed=[],before=new Map()
    let binaryDeletes
    if (previousBinaryReferences?.size) {
        for (const uuid of previousBinaryReferences) if (!currentReferenceCollector.references?.has(uuid))
            (binaryDeletes ??= new Set()).add(uuid)
    }
    setEvaluationPaths(object, evaluated)
    for(const key of Object.keys(index)){
        const value = index[key].value
        if(overlapsPath(key,'updated'))before.set(key,value)
        if(!after.has(key)||!sameIndexValue(value,after.get(key)))changed.push(key)
    }
    for(const key of after.keys())if(key!=='uuid'&&!index[key])changed.push(key)
    if (sameValues(current, after) && !binaryChanged && !binaryDeletes?.size) return object
    addMetadataChanges(object,before,after,changed,origin,reconciliation)
    if(object[DEFER]){
        for(const key of changed){
            if(!index[key])continue
            const entry=await object.getIndex(key)
            if(entry.index&&!Object.hasOwn(entry,SNAPSHOT))entry[SNAPSHOT]=entry.value
        }
        object[DEFER].queue(object,changed,origin,undefined,binaryDeletes)
        return object
    }

    const reinsert=[]
    for(const key of changed){
        let entry=index[key]
        if(entry){entry=await object.getIndex(key);if(entry.index)await entry.tree.remove(entry)}
        if(!after.has(key))delete index[key]
        else {entry??=(index[key]=new Entry(object,key));entry.value=after.get(key);reinsert.push(entry)}
    }
    for(const entry of reinsert)await object[ATTACH]?.(entry)
    return object
}

export function restoreLeafIndex(object,index){const target=object[INDEX];for(const key of Object.keys(target))delete target[key];Object.assign(target,index)}

function bindLeafReference(object, reference) { Object.defineProperty(object, LEAF_REFERENCE, { value: reference }) }

export function bindIndexRestore(object, restore) { Object.defineProperty(object, RESTORE, { value: restore }) }

export function attachIndexEntry(object, entry) { object[INDEX][entry.key] = entry }

const residentHas = (leaves, id) => Map.prototype.has.call(leaves, id)

export class Leaves extends Map {
    #loading

    constructor(local) {
        super()
        this.local = local
        this.persistence = local.persistence
        this.refs = new WeakMap()
        this.reads = 0
    }

    set(id, object) {
        super.set(id, object)
        if (object._tree === 'object') {
            let record = this.refs.get(object)
            if (!record) {
                record = { id, object, leaves: this }
                this.refs.set(object, record)
                bindLeafReference(object, record)
            }
            record.object = object
        }
        return this
    }

    async has(id) {
        if (typeof id !== 'string') return false
        if (this.deleted?.has(id)) return false
        if (super.has(id)) return true
        return this.persistence({ operation: 'has', kind: 'leaf', uuid: id })
    }

    async get(id) {
        if (typeof id !== 'string' || !id || this.deleted?.has(id)) return undefined
        const object = super.get(id)
        if (object) return object

        const loading = this.#loading ??= new Map()
        if (loading.has(id)) return loading.get(id)
        // All readers of this cold UUID share the same read and live leaf.
        const pending = Promise.resolve().then(() => this.#load(id))
        loading.set(id, pending)
        try { return await pending }
        finally { loading.delete(id) }
    }

    async #load(id) {
        let source
        try { source = await this.persistence({ operation: 'read', kind: 'leaf', uuid: id }) }
        catch (error) { if (error.code === 'ENOENT' || error.name === 'NotFoundError') return undefined; throw error }
        if (this.deleted?.has(id) || source === undefined || source === null) return undefined
        const resident = super.get(id)
        if (resident) return resident

        const data = source
        if (data.object.uuid !== id) throw new Error(`Persistence returned a mismatched leaf UUID: ${id}`)
        if (!this.belongs(data.object)) return undefined
        let object
        if (this.restore) object = this.restore(data, id)
        else {
            object = createLeaf(data.object, (data.object._tree ?? data.object.root) !== 'object')
            if (data.evaluate?.length) object[EVALUATE] = data.evaluate
        }
        object[BYTES] = data.bytes
        if (!residentHas(this, id)) this.set(id, object)
        this.reads++
        return super.get(id) ?? object
    }

    reference(id) { return super.get(id) }

    delete(id) {
        if (typeof id !== 'string' || !id) return super.delete(id)
        const object = super.get(id), record = object && this.refs.get(object)
        if (record) { record.object = null }
        return super.delete(id)
    }

    hydrate(record) { return record.object ?? this.get(record.id) }
}

export default Leaves
