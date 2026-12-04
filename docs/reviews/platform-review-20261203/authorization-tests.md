## teaching-instances-postgres.e2e-spec.ts · class host access · 10/10

- returns only the bound single host and records its teaching access
- returns only the bound single host and records its workspace access
- requires one deployed frozen node and returns only that node in either access area
- denies cross-class and cross-workspace requests before asking for a VNC link
- enforces separate credentials, VNC, and read grants for teaching single access
- enforces separate credentials, VNC, and read grants for workspace single access
- enforces separate credentials, VNC, and read grants for workspace range access
- rejects reclaimed, reclaiming, and expired environments before cloud access
- discards the VNC link when teaching authorization is lost during the cloud call
- discards the VNC link when workspace authorization is lost during the cloud call

## expiry-intake-atomicity.e2e-spec.ts · atomic automatic-destroy intake · 5/5

- rolls back supersession and new job insertion when the final instance write fails
- does not wait for another connection holding the manual-intake lock
- allows only one destroy intake when two connections race
- does not deadlock with a refresh completion that already holds its job row
- keeps expired intake and its new job inside the selected workspace
