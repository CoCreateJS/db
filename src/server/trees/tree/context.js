// Private engine/diagnostic contexts; not a package export.
export const treeContexts = new WeakMap()

// Resolved outcomes are associated with responses without entering public payloads.
export const mutationOutcomes = new WeakMap()

export function copyMutationOutcomes(source, target) {
    if (mutationOutcomes.has(source)) mutationOutcomes.set(target, mutationOutcomes.get(source))
    return target
}
