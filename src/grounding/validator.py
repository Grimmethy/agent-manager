"""Grounding validator for file citations in drafts.

This module provides functionality to validate file paths referenced in drafts
against the actual repository filesystem, with fuzzy matching fallback for
non-existent paths.
"""

import difflib
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional


@dataclass
class Draft:
    """Represents a draft with file path citations."""
    text: str
    file_paths: List[str] = field(default_factory=list)


@dataclass
class PathCorrection:
    """Represents a correction made to a file path citation."""
    original: str
    corrected: str
    status: str  # 'replaced' | 'unresolved'


@dataclass
class ValidatedDraft:
    """Result of validating a draft's file path citations."""
    corrected_draft: Draft
    corrections: List[PathCorrection] = field(default_factory=list)


def _extract_file_paths(draft: Draft) -> List[str]:
    """Extract file paths from a draft.

    Args:
        draft: The draft to extract paths from.

    Returns:
        List of file paths found in the draft.
    """
    try:
        if hasattr(draft, 'file_paths') and draft.file_paths:
            return list(draft.file_paths)
        return []
    except Exception:
        return []


def _find_closest_match(
    target_path: str,
    repo_root: Path,
    existing_files: List[str],
    threshold: float = 0.5
) -> Optional[str]:
    """Find the closest matching file path using fuzzy matching.

    Args:
        target_path: The path to find a match for.
        repo_root: The repository root directory.
        existing_files: List of existing file paths in the repository.
        threshold: Minimum similarity score to consider a match.

    Returns:
        The closest matching file path, or None if no match found.
    """
    try:
        best_match = None
        best_score = 0.0

        for existing in existing_files:
            # Normalize paths for comparison
            target_normalized = target_path.replace('\\', '/')
            existing_normalized = existing.replace('\\', '/')

            # Calculate similarity score
            score = difflib.SequenceMatcher(
                None,
                target_normalized,
                existing_normalized
            ).ratio()

            if score > best_score and score >= threshold:
                best_score = score
                best_match = existing

        return best_match
    except Exception:
        return None


def validate_draft(draft: Draft, repo_root: Path) -> ValidatedDraft:
    """Validate file citations in a draft against the repository filesystem.

    This function:
    1. Extracts all file paths referenced in the draft
    2. Checks each path against the actual repository filesystem
    3. For non-existent paths, searches the repo for the closest matching file
    4. Returns a ValidatedDraft with corrected citations and a list of corrections

    Args:
        draft: The draft to validate.
        repo_root: The root directory of the repository.

    Returns:
        ValidatedDraft containing the corrected draft and list of corrections.
        Never raises an exception - always returns a result.
    """
    try:
        # Extract file paths from the draft
        file_paths = _extract_file_paths(draft)

        # Build corrected draft
        corrected_paths = []
        corrections = []

        # Get list of existing files for fuzzy matching
        try:
            existing_files = [
                str(p.relative_to(repo_root))
                for p in repo_root.rglob('*')
                if p.is_file()
                and '.git' not in str(p)
            ]
        except Exception:
            existing_files = []

        # Validate each file path
        for path in file_paths:
            try:
                full_path = repo_root / path
                if full_path.exists():
                    # Path exists, no correction needed
                    corrected_paths.append(path)
                else:
                    # Path doesn't exist, try to find closest match
                    closest_match = _find_closest_match(
                        path, repo_root, existing_files
                    )

                    if closest_match:
                        # Found a match, use it
                        corrected_paths.append(closest_match)
                        corrections.append(PathCorrection(
                            original=path,
                            corrected=closest_match,
                            status='replaced'
                        ))
                    else:
                        # No match found, keep original with unresolved status
                        corrected_paths.append(path)
                        corrections.append(PathCorrection(
                            original=path,
                            corrected=path,
                            status='unresolved'
                        ))
            except Exception:
                # On any error, keep the original path
                corrected_paths.append(path)
                corrections.append(PathCorrection(
                    original=path,
                    corrected=path,
                    status='unresolved'
                ))

        # Create corrected draft
        corrected_draft = Draft(
            text=draft.text,
            file_paths=corrected_paths
        )

        return ValidatedDraft(
            corrected_draft=corrected_draft,
            corrections=corrections
        )

    except Exception:
        # Catch-all: return empty corrections on any unexpected error
        return ValidatedDraft(
            corrected_draft=draft,
            corrections=[]
        )
