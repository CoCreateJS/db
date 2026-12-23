import test from 'node:test'
import assert from 'node:assert/strict'
import { writeAccounting, storageTables } from './benchmarks/shared/storage-report.mjs'

test('pending writes are reported as outstanding, never as eliminated by coalescing', () => {
    const rows = writeAccounting({
        submittedRequestsByKind: { 'leaf.write': 1000 },
        submittedWriteBytesByKind: { 'leaf.write': 100000 },
        outstandingRequestsByKind: { 'leaf.write': 900 }
    }, { 'leaf.writeFile': { startedCalls: 100, completedCalls: 100, payloadBytesCompleted: 10000 },
        'leaf.rename': { completedCalls: 99 } })
    assert.equal(rows.leaf.submittedWriteRequests, 1000)
    assert.equal(rows.leaf.outstandingWriteRequests, 900)
    assert.equal(rows.leaf.supersededWriteRequests, 0)
    assert.equal(rows.leaf.filesystemWritesCompleted, 100)
    assert.equal(rows.leaf.fileReplacementsCompleted, 99)
    assert.equal('requestReductionPercent' in rows.leaf, false)
    const markdown = storageTables(rows)
    assert.match(markdown, /Requests submitted to Persistence, before coalescing/)
    assert.match(markdown, /Filesystem writes after coalescing/)
    assert.match(markdown, /In-memory branch mutation counts are not measured/)
})

test('explicit superseded/cancelled results stay separate from actual file completions', () => {
    const rows = writeAccounting({
        submittedRequestsByKind: { 'branch.write': 10 },
        supersededRequestsByKind: { 'branch.write': 7 },
        cancelledRequestsByKind: { 'branch.write': 1 },
        outstandingRequestsByKind: { 'branch.write': 1 }
    }, { 'branch.writeFile': { startedCalls: 2, completedCalls: 1, payloadBytesCompleted: 512 } })
    assert.equal(rows.branch.supersededWriteRequests, 7)
    assert.equal(rows.branch.cancelledWriteRequests, 1)
    assert.equal(rows.branch.outstandingWriteRequests, 1)
    assert.equal(rows.branch.filesystemWritesStarted, 2)
    assert.equal(rows.branch.filesystemWritesCompleted, 1)
    assert.equal(rows.branch.filesystemWritePayloadBytesCompleted, 512)
})

test('Sprout metadata and index root accounting remain independent', () => {
    const rows = writeAccounting({
        submittedRequestsByKind: { 'root.write': 5, 'sprouts.write': 2 },
        submittedWriteBytesByKind: { 'root.write': 500, 'sprouts.write': 200 }
    }, { 'root.writeFile': { startedCalls: 5, completedCalls: 5, payloadBytesCompleted: 500 },
        'sprouts.writeFile': { startedCalls: 2, completedCalls: 2, payloadBytesCompleted: 200 } })
    assert.equal(rows.root.submittedWriteRequests, 5)
    assert.equal(rows.sprouts.submittedWriteRequests, 2)
    assert.equal(rows.root.filesystemWritesCompleted, 5)
    assert.equal(rows.sprouts.filesystemWritesCompleted, 2)
})
