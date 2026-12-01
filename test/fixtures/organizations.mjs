// Stable organization scopes backed by the CoCreateDB test fixtures.
export const TEST_ORGANIZATION_IDS = Object.freeze([
    '01a22f4b24927248847825cdabbfcb2e',
    '01a22f4b249277ae9a7a675d0886b794'
])

export function benchmarkOrganizationId(index) {
    if (!Number.isSafeInteger(index) || index < 0) throw new TypeError('Organization index must be a non-negative integer')
    return TEST_ORGANIZATION_IDS[index] ?? (index + 1).toString(16).padStart(24, '0')
}
