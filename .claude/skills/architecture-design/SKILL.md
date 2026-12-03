---
name: architecture-design
description: Step 2 procedure. Produce architecture.md from requirements.md.
---
1. Read requirements.md fully; confirm it is committed.
2. Write `architecture.md` with: context and goals; Mermaid component diagram; component table (responsibility, interface, requirements covered); technology choices with alternatives and rationale; data model (order, contact, opt-in, event); sequence diagrams for track, SMS notify and STOP; security design (validation, rate limit, uniform errors, masking); error handling and retries; config/env vars; folder structure; traceability FR/NFR → component.
3. List risks and open questions at the end.
4. Present a summary and get user approval, then commit `docs(ORD-3): add architecture.md`.
