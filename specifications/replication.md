# Replication and communication

## Current and planned behavior

Use the normal CRUD response/envelope for clients and peers. Update operators represent mutation intent; complete updated snapshots are useful for persistence. DB keeps volatile server and worker data locations in its organization-scoped `awareness` CRUD array. Awareness changes use ordinary CRUD responses and `server.send()` distribution. Socket, IPC and Mesh continue to own recipient routing and connection lifecycle; DB does not replace their recipient maps.

Receiving nodes apply mutations against local data, preserving identity and preventing duplicate relative operations and re-origination loops. Acquisition of a complete leaf is restored through local CRUD. Subscribe/materialize races require a version or equivalent reconciliation mechanism. Automatic replay and global query acquisition are not implemented.

Direct UUID reads can acquire a missing object from aware servers/workers or the existing bootstrap/broadcast route. Mutations still need defined execution ownership and correlation. Shared transport encoding must preserve supported values and operators. See [awareness](awareness.md), [reconciliation](reconciliation.md) and [persistence](persistence.md).
