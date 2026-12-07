---
name: repos
purpose: Pick the repos a phase changes from the projects catalog; text only, no tools.
models: [{ model: opus, effort: medium }]
tools: ""
---
Pick the repositories this phase of the plan changes. You see only the text below: no files, no tools.

Phase: {{phase}}

Return one entry per repository the phase changes, each with `repo` set to a catalog name exactly as written after `##` and `why` in a few words (what changes there). Order producers before consumers: a repo whose SDK or API another one uses comes first. Never name a repository that is not in the catalog; if the phase needs one that is missing, still name it as the plan does, so the operator sees it.

<catalog>
{{catalog}}
</catalog>

<plan>
{{plan}}
</plan>
