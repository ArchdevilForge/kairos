#!/usr/bin/env python3
"""Validate commit messages against AGENTS.md Conventional Commits rules.

Rules (AGENTS.md):
- Header format: type(scope): description  (scope and breaking '!' are optional)
- Allowed types: feat, fix, refactor, docs, test, chore
- Subject line length: <= 72 characters
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ALLOWED_TYPES = ("feat", "fix", "refactor", "docs", "test", "chore")
MAX_SUBJECT_LEN = 72

# Permit git-generated merge and autosquash headers.
BYPASS_PREFIXES = ("Merge ", "fixup! ", "squash! ", "amend! ")

HEADER_RE = re.compile(
    r"^(?P<type>[a-zA-Z]+)(?:\((?P<scope>[a-zA-Z0-9._/-]+)\))?(?P<breaking>!)?:\s+(?P<desc>.+)$"
)


def extract_subject(raw_message: str) -> str:
    """Return the first non-empty, non-comment line of a commit message."""
    for line in raw_message.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        return stripped
    return ""


def validate_subject(subject: str) -> list[str]:
    """Return a list of validation error strings (empty if valid)."""
    if not subject:
        return ["Commit message subject is empty."]

    if subject.startswith(BYPASS_PREFIXES):
        return []

    errors: list[str] = []
    match = HEADER_RE.match(subject)
    if not match:
        errors.append(
            "Invalid Conventional Commit header. Expected 'type(scope): description' "
            f"or 'type: description' with type in: {', '.join(ALLOWED_TYPES)}."
        )
    else:
        commit_type = match.group("type")
        if commit_type not in ALLOWED_TYPES:
            errors.append(
                f"Disallowed commit type '{commit_type}'. "
                f"Allowed types (AGENTS.md): {', '.join(ALLOWED_TYPES)}."
            )

    if len(subject) > MAX_SUBJECT_LEN:
        errors.append(
            f"Subject length is {len(subject)} characters (max {MAX_SUBJECT_LEN}). "
            "Move extra details to the commit body after a blank line."
        )

    return errors


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print("Usage: check_commit_msg.py <commit-msg-file>", file=sys.stderr)
        return 2

    msg_path = Path(argv[1])
    raw_message = msg_path.read_text(encoding="utf-8", errors="replace")
    subject = extract_subject(raw_message)
    errors = validate_subject(subject)

    if errors:
        print(f"[commit-msg] Rejected subject: {subject!r}", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        print(
            "  Example: feat(detector): add volume confirmation gate",
            file=sys.stderr,
        )
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
