# Biome GritQL plugins: gotchas

Verified on Biome 2.4.12. Check the installed version (`biome --version`) and the current docs
via Context7 before relying on these.

- GritQL can't match comments: a snippet pattern doesn't match them, and `comment()` fails to
  compile. A rule about comments stays `semantic`, or needs a different linter.
- The object form `plugins: [{ path, includes }]` exists only from 2.5. On 2.4, scope a plugin
  with `overrides[].plugins`.
- A snippet regex must match the whole text. `r"^(is|has)[A-Z][\s\S]*"` never matches;
  `or { r"is[A-Z].*", r"has[A-Z].*" }` does.
