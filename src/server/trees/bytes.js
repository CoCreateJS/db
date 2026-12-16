export const byteLength = content => typeof globalThis.Buffer?.byteLength === 'function'
    ? globalThis.Buffer.byteLength(content, 'utf8')
    : new TextEncoder().encode(content).byteLength
