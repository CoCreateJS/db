import { evaluateAsync } from '@cocreate/evaluate'
import { dotNotationToObject, getValueFromObject } from '@cocreate/utils'

/** Resolve only Leaf-recorded expressions on the caller-owned read snapshot. */
export async function resolveValues(object, paths, payload) {
    for (const path of paths) {
        const value = getValueFromObject(object, path)
        let expression = value && typeof value === 'object' && !Array.isArray(value) &&
            Object.keys(value).length === 1 && Object.hasOwn(value, '$evaluate')
            ? Object.getOwnPropertyDescriptor(value, '$evaluate')?.value : value
        if (typeof expression === 'string' && /^\$(?:evaluate|evaluateAsync)\([\s\S]*\)$/.test(expression)) {
            const body = expression.slice(expression.indexOf('(') + 1, -1)
            try { expression = JSON.parse(body) } catch { expression = body }
        }
        const result = await evaluateAsync({ executeAST: expression, node: object, payload })
        dotNotationToObject({ [path]: result }, object)
    }
    return object
}
