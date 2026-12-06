# Vendor HTTP mock

Stands in for an outside API called over plain HTTP. Built from the vendor's docs, never a live call.

- One node file exporting a `createServer` factory; runs standalone when it is the entry point (compare `realpathSync(argv[1])`), port from env (`base + SLOT_PORT_OFFSET`).
- Answers each documented sandbox test card/trigger value with the vendor's exact status, body and headers (e.g. decline, insufficient funds, rate limit + `Retry-After`); refuses malformed requests like the vendor (400). Success returns a random id.
- `GET /health` for the `start.ready` check.
- Smoke check: start the factory on port 0, assert each trigger's status, body and headers. Seconds, no stack; put it in `proof` (stack down).
- Adding a new failure mode = one more trigger branch + one smoke assertion + FEATURES.md line (update both together).
- Gotcha: mock must be slot-aware (port from env); the app's vendor base URL must point at it via env.
