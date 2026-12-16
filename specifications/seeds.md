# Seeds and configuration

`organization.seeds` is the flat map of logical hierarchy definitions used to
resolve an organization’s Trees. Each named Seed definition contains a UUID and,
when nested, its parent Seed UUID:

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

An initial definition may omit UUIDs and use Seed names for parents. DB assigns
missing UUIDs, resolves parent names, and stores the resolved map as
`organization.seeds`. Payload Seed names address entries directly. Their UUIDs
identify configured entry points; parent links define which Seed references the
payload must provide. Trees hold structural and ordinary data Leaves; created
data is not copied into the Seed definitions.

DB startup `config.seeds` initializes the platform organization. DB uses that
platform context to resolve tenant organization records, and each resolved
organization exposes its own Seeds at the top level. Memory policy remains in
DB’s global configuration.

Names are unique within the flat map. Unknown parents, duplicate UUIDs, and
parent cycles are rejected. A parentless Seed is an independent entry point.

`organization.db.seeds.get(name)` returns one Seed definition; calling it
without a name returns the full map. Add, replace, or remove one definition with
`organization.db.seeds.execute({ operation: 'set', path: name, data })`; `data`
is the complete `{ uuid?, parent? }` entry, and `undefined` removes it. The
organization context has no nested `config` object. Tree indexes and data
remain owned by their Trees and persistence resources.
