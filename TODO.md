Extend CoCreateDB to support distributed CRUD execution across servers and workers using organization-scoped resource awareness.

CoCreateDB is responsible for managing awareness, discovering available resources, coordinating remote execution, restoring returned resources, and managing persistence.

The objective is to leverage existing database engines across the network, minimize network requests, avoid redundant Tree traversal and index modifications, and maintain the existing CRUD API.
Awareness is maintained within each organization's existing database as a standard array named awareness.

Each awareness document represents the relationship between a server and a resource available on that server.
```javascript
{
    uuid: 'awarenessUuid',
    serverId: 'serverUuid',
    leafId: 'leafUuid',
    workers: [1, 2, 4]
}

```
The awareness document has its own independently generated UUID.
- serverId identifies the server maintaining the resource.
- leafId identifies the resource available on that server.
- workers identifies the workers maintaining that resource.
Each server-to-resource relationship is represented by an independent document. Multiple workers maintaining the same resource on the same server share the corresponding awareness document.

This structure allows CoCreateDB to independently index and query resource UUIDs, server IDs, and worker membership using its existing query engine.
CoCreateDB is responsible for creating, updating, querying, and deleting awareness records.

When a resource becomes available to a worker, CoCreateDB creates or updates the corresponding awareness document and adds the worker ID to the workers array.

When discovering a resource, CoCreateDB queries the organization's awareness array using the resource UUID and a limit of one eligible result.

When a worker releases an organization, CoCreateDB queries awareness documents matching the server ID and containing the worker ID. The worker ID is removed from the matching documents.

When an awareness document no longer contains any workers, the document is deleted.

When a server releases an organization, all awareness documents matching its server ID are deleted from that organization's awareness array.

When a server terminates, its awareness documents are removed across the organizations it maintained.

Awareness remains available until the corresponding resources have been safely released and pending persistence responsibilities have been completed.

Awareness operations are internal database operations and are excluded from recursive awareness generation.
When CoCreateDB receives a CRUD request requiring resources that are unavailable locally, it queries awareness to determine whether another server or worker maintains the required resources.

When an eligible remote server is available, CoCreateDB forwards the original CRUD request to that server for execution.

The receiving server executes the request using its existing database engine, Tree structures, document leaves, and index branches.

The receiving server performs the complete operation, including any necessary Tree traversal, document modifications, index entry modifications, branch creation, branch removal, and structural changes.

The remote server returns:
- The standard CRUD response.
- The requested document leaves.
- The relevant primary branches.
- All created or modified branches and leaves resulting from the operation.
- References to deleted resources and any changed Tree metadata required to incorporate the operation.
For read operations, the response includes the requested documents and relevant resources needed for local restoration.

For mutation operations, the response includes the complete set of resource changes produced by the operation.
The requesting CoCreateDB instance incorporates the resources returned by the executing server using the existing Tree restoration and hydration mechanisms.

Returned document leaves and branches become locally available resources.

The requesting instance registers awareness for the resources it has acquired and assumes persistence responsibility for the returned modifications.

The original CRUD response is returned to the requesting user.

The CRUD operation is executed once by the remote database engine. The requesting instance incorporates the resulting resources rather than repeating the CRUD operation and reconstructing the affected indexes.

Persistence responsibility is transferred reliably, ensuring that the executing server retains responsibility until the requesting instance has accepted the changes.
Persistence remains a passive resource storage mechanism.

When a resource is unavailable locally and cannot be obtained through an eligible remote database engine, CoCreateDB retrieves the required resources through its existing persistence interface.

When a resource UUID is known, the resource can be retrieved directly.

When an indexed query requires traversal, CoCreateDB retrieves the primary branch and progressively restores the required descendant branches until the relevant document leaves are located.

The operation is then executed locally using the existing Tree engine.

Only created, modified, or deleted resources are submitted for persistence.

The existing memory management, harvesting, disk storage, and restoration mechanisms continue to manage resource availability and memory consumption.
CoCreateDB manages organization-specific resource availability independently of active application connections.

When an organization disconnects from a worker, CoCreateDB retains its resources and awareness while pending operations or persistence responsibilities remain.

Once those responsibilities are completed, CoCreateDB releases the organization's resources and removes the corresponding worker awareness.

Server termination follows the same lifecycle across all organizations maintained by the server.
CoCreateDB
- Awareness management and resource discovery.
- Distributed CRUD execution coordination.
- Document and index resource restoration.
- Persistence management.
- Organization-specific resource lifecycle management.
Cluster and Socket
- Communication between servers and workers.
- Routing requests to the identified server and worker.
- Returning execution results and associated resources.
Persistence
- Reading, writing, and deleting serialized storage resources.
Review the existing CoCreateDB, Cluster, and persistence implementations and integrate this architecture using the existing CRUD, Tree, restoration, indexing, and persistence mechanisms.

Reuse the existing resource serialization format wherever possible for transferring resources between database instances.

Preserve the existing public CRUD API and ensure that distributed execution remains transparent to the requesting application.