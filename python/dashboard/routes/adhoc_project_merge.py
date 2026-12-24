"""Pure project-merge helper for adhoc task rows (step 1 of 3).

This module is pure: no I/O, no app imports, no queue reads, no module-level state.
Nothing imports it yet; step 2 wires it into the adhoc route, and step 3 removes the old path.

Registry entries follow read_project_registry(): {repoRoot, pipelineDir, domainsPath, label}.
"""

# Same sentinel as queue_project_filter.ALL (mirrored so this module stays import-free).
ALL = "all"


def merge_adhoc_projects(registry, rows_by_project, project):
    """Merge adhoc rows across registered projects and apply the project filter.

    registry: list of registry entry dicts, each with a 'label' (and optional 'repo' or 'repoRoot').
    rows_by_project: mapping of label -> list of row dicts (each row has an 'id').
    project: ALL, or a registry label.

    Each kept row is a copy tagged with 'project' (the label) and 'repo'
    (registry 'repo', else 'repoRoot', else 'unknown'). Rows are deduped on
    (project, id), keeping the first occurrence. Rows from other projects, when a
    single project is requested, are listed in filteredOut.

    Returns {"rows": [...], "filteredOut": {"count": n, "items": [{"project", "id"}, ...]}}.
    Raises ValueError listing the sorted known project names for an unregistered project.
    """
    labels = []
    repos = {}
    for entry in registry:
        if not isinstance(entry, dict) or not entry.get("label"):
            continue
        label = entry["label"]
        if label not in repos:
            labels.append(label)
            repos[label] = entry.get("repo") or entry.get("repoRoot") or "unknown"

    known = sorted(labels)
    if project != ALL and project not in repos:
        raise ValueError(f"unknown project: {project}; known projects: {', '.join(known)}")

    kept = []
    filtered_out = []
    seen = set()
    for label in labels:
        for row in rows_by_project.get(label) or []:
            if not isinstance(row, dict):
                continue
            row_id = row.get("id")
            key = (label, row_id)
            if key in seen:
                continue
            seen.add(key)
            tagged = dict(row)
            tagged["project"] = label
            tagged["repo"] = repos[label]
            if project == ALL or label == project:
                kept.append(tagged)
            else:
                filtered_out.append({"project": label, "id": row_id})

    return {
        "rows": kept,
        "filteredOut": {"count": len(filtered_out), "items": filtered_out},
    }
