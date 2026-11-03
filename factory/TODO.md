# TODO

- Plan decision stores (`<repo>/.factory/plans/<name>-<hash>/`) are never deleted. Pick when: e.g. plan file gone
  (each store's `plan.json` has the path), but a resumable phase run would then lose its decisions and its
  `supersedes` ids.
