# Microsoft Recall: ambient screen-capture backlash in a single-user, local (non-SaaS) context

**Recorded from:** bd-1788695922668
**Date:** 2026-11-30
**Kind:** reference

## Summary

Microsoft Recall (Windows 11, announced May 2024) took periodic full-screen snapshots
to build a searchable local index. It was explicitly a single-user, on-device feature
-- not a multi-tenant SaaS product, not a cloud sync, not a third-party data handler.
It still triggered massive public backlash over capturing passwords, banking data, and
confidential files ambiently, forcing Microsoft to make it opt-in-only, add
sensitive-data filtering, and require re-authentication (Windows Hello) before viewing
captured data, delaying release by approximately six months.

## Relevance to agent-manager

agent-manager's dashboard is also single-operator / local. The concept's own description
assumes "local, single-operator" removes privacy concern -- Recall is a real, concrete
counter-example proving ambient full-context capture remains objectionable even without
a multi-tenant angle, specifically because of what MIGHT be on screen (a task's
`implementResponse` could embed API keys, file contents, secrets) at the moment of
capture, not who else could see it.

## Design implication

A heuristic redactor that claims to catch "all secrets" in `implementResponse`,
`rawDiff`, or `promptContext` would give a false sense of security and could silently
miss embedded content. The current approach in `python/dashboard/app.py` -- stripping
`planResponse`/`implementResponse`/`promptContext` from list views in
`task_summary()` because "those can carry tens of thousands of characters of embedded
file content" -- is the correct scope: list views should not carry potentially
sensitive content. Detail views serve the local operator who already has the files on
disk and can review them directly.
