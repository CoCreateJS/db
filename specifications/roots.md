# Roots and configuration

`organization.roots` is the key for entering an organization’s stored tree. It is one
flat object keyed by payload root names. Each entry contains only its UUID and,
when nested, its parent root UUID:

DB startup `config.roots` initializes the platform organization. DB uses that
platform context to resolve tenant organization records; each resolved context
then exposes that organization’s own roots at the top level. Memory policy stays
in DB’s global configuration.

```js
{
    storage: { uuid: 'storage-uuid' },
    database: { uuid: 'database-uuid', parent: 'storage-uuid' },
    array: { uuid: 'array-uuid', parent: 'database-uuid' },
    object: { uuid: 'object-uuid', parent: 'array-uuid' },
    index: { uuid: 'index-uuid', parent: 'array-uuid' },
    files: { uuid: 'files-uuid' }
}
```

An initial definition may omit UUIDs and use root names for parents:

```js
{
    storage: {},
    database: { parent: 'storage' },
    array: { parent: 'database' },
    object: { parent: 'array' },
    index: { parent: 'array' },
    files: {}
}
```

DB assigns missing UUIDs, resolves parent names to UUIDs, and stores the
resolved map as `organization.roots`. Payload root names address entries directly. Their UUIDs identify
the configured entry points; parent links define which root references the
payload must provide. DB follows those roots into their Trees to find structural
branches and ordinary data leaves. Created data is not copied into the root
configuration.

Names are unique within the flat root map. Unknown parents, duplicate UUIDs and
parent cycles are rejected. A parentless root is an independent entry point.

`organization.db.root.get(name)` returns a root entry; calling it without a name
returns the full map. Add, replace or remove one entry with
`organization.db.root.execute({ operation: 'set', path: name, data })`; `data`
is the complete `{ uuid?, parent? }` entry, and `undefined` removes it. The
organization context has no nested `config` object. Tree indexes and data remain
owned by their Trees and persistence resource.
