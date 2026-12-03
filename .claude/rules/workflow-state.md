# Workflow State Rule
- Pipeline progress is derived from which documents exist in the repo root: requirements.md, architecture.md, design-review.md, impl-plan.md, code-review.md, verification.md, pr-description.md.
- A step may start only if its input document exists and was committed.
- On start of any step, state which document you are reading and which you will produce.
- Record unresolved questions in the document under "Open Questions"; do not guess.
