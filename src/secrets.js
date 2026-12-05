// Secrets handling module.
//
// Reference: bd-1788695922668 (Microsoft Recall: ambient screen-capture backlash in a
// single-user, local (non-SaaS) context).
//
// This module intentionally does NOT implement a heuristic scanner for ambient task
// content (implementResponse, rawDiff, promptContext). The Microsoft Recall precedent
// (Windows 11, announced May 2024) demonstrated that even a single-user, on-device
// feature that never uploads to a multi-tenant SaaS still triggered massive backlash
// because the captured context MIGHT contain passwords, banking data, or confidential
// files at the moment of capture -- the concern is what is on screen, not who else
// could see it. agent-manager's detail endpoint (/api/task/<state>/<task_id>) returns
// the full task JSON including planResponse/implementResponse/rawDiff/promptContext
// to the local operator; the same lesson applies: a heuristic redactor that claims to
// catch "all secrets" would give a false sense of security and could silently miss
// embedded API keys or file contents in implementResponse. The strip in task_summary()
// (python/dashboard/app.py) for list views is the only redaction currently in place and
// is the correct scope: list views should not carry tens of thousands of characters of
// potentially sensitive file content. Detail views serve the local operator who already
// has the files on disk.
