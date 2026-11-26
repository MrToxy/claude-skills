# System map

Fill one section per bug. Keep entries as `file:line` plus one line.

## Entry points
Routes, consumers, CLIs and crons that reach the faulty unit.

## Faulty unit
Function or config, its inputs and outputs, and every caller.

## Concepts
Each domain concept the unit touches. Flag any place where one structure or
identifier stands for two concepts (raw vs resolved id, tenant vs branch, user
vs account).

## Identifier flow
For each id on the path: where it is created, where it is resolved, and which
consumers use the raw vs the resolved value.

## External systems
Per system:
- endpoint and handler `file:line` (read the server side, not just the SDK)
- what it does with unknown or missing input
- idempotency (safe to re-send?)
- error responses, and whether our caller swallows them
- caching or async queues between us and it

## Data at rest
Tables and indexes written on this path, and who else reads them.
