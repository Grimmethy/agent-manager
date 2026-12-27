# Deep dive: duriantaco/skylos — deadcode community

Status: partial. The source file named in the community listing is not present in this checkout, so this document is built from the file content supplied with the task. Everything below is marked verified or unverified accordingly.

## 1. Member files

Read-only check run for this document:

```
$ git ls-files skylos/visitors
(no output)
```

The primary checkout has no `skylos/` directory (top-level listing checked). No registered root from `list_roots` is a skylos repo. Therefore:

- `skylos/visitors/languages/java/__init__.py` — **unverified**: not present in this checkout; content taken from the task input.
- `skylos/visitors/languages/java/core.py` (`JavaCore`) — **unverified**: imported by the file above, not visible.
- `skylos/visitors/languages/java/danger.py` (`scan_danger`) — **unverified**: imported, not visible.
- `skylos/visitors/languages/java/quality.py` (`scan_quality`) — **unverified**: imported, not visible.

No existing path is cited as verified, because the `git ls-files` output is empty.

## 2. Java scan path

File: `skylos/visitors/languages/java/__init__.py` (content from task input).

`scan_java_file(file_path, config=None, *, enable_quality_rules=True, enable_danger_rules=True)`:

1. Reads the file as bytes. On any exception, returns the failure tuple (see section 3).
2. Resolves `complexity` from `config` (default 10), then overrides it with `config["languages"]["java"]["complexity"]` if present.
3. Builds `JavaCore(file_path, source)` and calls `.scan()`.
4. Runs `scan_danger(core.root_node, file_path, lang=core.lang)` only if `enable_danger_rules`; otherwise `[]`.
5. Runs `scan_quality(core.root_node, source, file_path, threshold=complexity_limit, lang=core.lang)` only if `enable_quality_rules`; otherwise `[]`.
6. Returns the 13-element success tuple (section 3).

## 3. Return-tuple contract

| Path | Length | Elements (in order) |
|---|---|---|
| Success | 13 | `core.defs`, `core.refs`, `set()`, `set()`, `DummyVisitor()`, `DummyVisitor()`, `q_findings`, `d_findings`, `[]`, `None`, `None`, `config`, `core.raw_imports` |
| Read failure | 12 | `[]`, `[]`, `set()`, `set()`, `DummyVisitor()`, `DummyVisitor()`, `[]`, `[]`, `[]`, `None`, `None`, `config` |

The failure tuple has no `core.raw_imports` slot, so its length differs from the success tuple.

**Open question:** the caller's unpacking behavior is **unverified**. The caller lives in the pipeline, which is not present in this checkout. It is not known whether any caller unpacks a fixed count. If one does, the 12-element failure tuple would fail to unpack into a 13-name target. Do not treat this as a confirmed crash until the caller is read. Read-only check to settle it (in a checkout that has the pipeline): `grep -rn "scan_java_file" <repo>` and inspect each call site's unpacking.

## 4. Placeholder contract

`DummyVisitor` is a placeholder for non-Python files so they satisfy the pipeline tuple format. It sets these attributes:

- `is_test_file: bool = False`
- `test_decorated_lines: set[int]`
- `dataclass_fields: set[str]`
- `pydantic_models: set[str]`
- `class_defs: dict`
- `first_read_lineno: dict`
- `framework_decorated_lines: set[int]`
- `detected_frameworks: set[str]`

All are empty or false. Its purpose is shape compatibility, as the success and failure paths both pass two instances in the visitor positions.

## 5. Unverified claims and how to settle them

| Claim | Read-only check |
|---|---|
| `JavaCore`, `scan_danger`, `scan_quality` exist in sibling modules | `git ls-files skylos/visitors/languages/java` |
| Pipeline unpacks the tuple into a fixed count | grep the call sites of `scan_java_file` and read their unpacking |
| Failure tuple length matches what callers expect | read the caller after the grep above |
| Output shape of `JavaCore.defs` / `.refs` / `.raw_imports` | read `core.py` once it is present |

## 6. Idle cost

None. This document adds no polling, watching, or periodic work.
