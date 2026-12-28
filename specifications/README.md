# CoCreateDB specifications

These documents describe the staged engine contract and external integration requirements. **Current** means implemented in this checkpoint; **planned** means a requirement, not a shipped capability. Illustrative code does not establish additional APIs.

- [Architecture](architecture.md): engine and integration boundaries.
- [Seeds](seeds.md): logical hierarchy configuration and structural identity.
- [Data](data.md): living leaves and identity.
- [Indexes](indexes.md): runtime trees and selection.
- [CRUD](crud.md): envelopes and operations.
- [Mutations](mutations.md): application and update responses.
- [Reconciliation](reconciliation.md): planned conflict handling.
- [Replication](replication.md): external mutation delivery.
- [Canonical Awareness](awareness.md): resource addresses, native holders, logical client registrations and Send routing.
- [Persistence](persistence.md): Tree resource boundary and adapter-owned policy.
- [Edge cases](edge-cases.md): conformance and outstanding requirements.

The [project README](../README.md) describes usage, client/server runtimes and benchmarks. CoCreateDB is the local database engine on both browser clients and Node servers. The browser client can use the existing `window.CoCreate.socket` service to send requests and apply incoming successful database events; DB does not import Socket or establish connections. Browser storage uses OPFS and disk-first processing. Node server storage uses the filesystem and defaults to adaptive Hot/Warm residency. DB composes a standalone local persistence subsystem by default. Tree hands serialized changes through `execute()`; Persistence snapshots and owns them independently of Tree harvesting. Persistence can be disabled for memory-only operation. Generic external targets are optional and default to none. There is no mandatory index.json, durable root pointer, organization-specific engine or recipient inventory. Structural configuration and ordinary data are separate. Runtime indexes are derived from living leaves.
