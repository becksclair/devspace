# Open work

| Item | Acceptance criteria |
| --- | --- |
| 015 · T3 voice | Confirm the phase 3 rollout and complete the phase 2 phone voice check for project setup, model selection, scheduling and renaming projects and threads. |
| 016 · Managed checkout retention | Keep a checkout on close or idle cleanup if removing it could lose changes, detached commits, clone-only refs or stashes. Retain it when Git cannot establish safety. |
| 020 · T3 availability | Warm the catalog before the first session. End a timed-out CLI call even when descendants hold its pipes. Treat blank optional workspace roots and inbox timestamps as absent. |
| 022 · Node payloads | Align gateway and node size limits. Authenticate before parsing. For authenticated requests return JSON errors for malformed (400) and oversized (413) bodies. Page changes by serialized size, flag irreducibly large files, and never advance review past deferred changes. Cover renames, binary files and changes of file type. |

The full acceptance cases and earlier untriaged findings are in the Git snapshot
at `cc36ac4dd163303ef87441804ad07e83f57d4d21` under `plans/`. The November
audit tables in `plans/README.md` track G09–G11, G13–G23 and F09–F27.
