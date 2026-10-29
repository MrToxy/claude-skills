# Shop

## Code style
- Null checks use `== null` / `!= null`, never `=== null` or `=== undefined`.
- Prefer `type` over `interface`.
- No comments inside function bodies. A doc comment above a function is fine.
- Service functions that throw when a record is missing end with `OrFail`.
