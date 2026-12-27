# Seeds and configuration

`organization.seeds` is the flat map of logical hierarchy definitions used to
resolve an organization’s Trees. Each named Seed definition contains its parent
Seed name when nested:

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

Seed definitions do not receive generated structural UUIDs. DB stores the named
map as `organization.seeds` and resolves parent links by name. Payload Seed
names address entries directly; parent links define which named references the
payload must provide. Named scope plus organization identifies each structural
Sprout, while created data Leaves retain their UUIDs.

DB startup `config.seeds` initializes the platform organization. DB uses that
platform context to resolve tenant organization records, and each resolved
organization exposes its own Seeds at the top level. Memory policy remains in
DB’s global configuration.

Names are unique within the flat map. Unknown parents and parent cycles are
rejected. A parentless Seed is an independent entry point.

`organization.db.seeds.get(name)` returns one Seed definition; calling it
without a name returns the full map. Add, replace, or remove one definition with
`organization.db.seeds.execute({ operation: 'set', path: name, data })`; `data`
is the complete `{ parent? }` entry, and `undefined` removes it. The
organization context has no nested `config` object. Tree indexes and data
remain owned by their Trees and persistence resources.
