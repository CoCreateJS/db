# Replication and communication

DB executes CRUD against its local Trees. When its ordinary resolved mutation
is dispatched through Send, Send discovers native holders from canonical
`system / awareness / objects` registrations and logical client subscriptions
from `system / awareness / clients`. Socket transports the selected message and
owns live connection handling. These responsibilities do not use an attached
Awareness selector or CRUD response metadata.

Persistence uses Send's public `getAwareness(payload)` method to look up native
holders for resource acquisition after a local miss. The discovery payload uses
logical `storage`, `database`, `array`, and Leaf `object` UUID components. The
separate persistence read sent to a selected holder retains its persistence
descriptor.

Native registration records distinguish server-level persisted availability
from worker-level ownership. Logical client records describe access to a
resource and are registered by server DB execution, not by the browser. See
[canonical Awareness](awareness.md) for address matching, eligibility, and
lifecycle details.

Registration upserts are ordinary CRUD and are not atomic query-and-create
operations. Concurrent registration can produce duplicate canonical identities;
Send deduplicates equivalent destinations but does not repair those records.
Multi-record upsert does not guarantee that every missing record is created.
Native distributed convergence and reconnect/disconnect ordering remain subject
to integration validation. Availability records do not provide transactional
replication, conflict resolution, or a global durability guarantee.
