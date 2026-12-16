"""Bundles Matrix CLI & runtime source into a lightweight Linux-friendly tarball."""

from __future__ import annotations

import os
import tarfile
from pathlib import Path

INCLUDE_PATHS = (
    "package.json",
    "packages",
    "apps/cli",
    "apps/desktop/package.json",
    "apps/desktop/src",
)

SKIP_DIRS = frozenset({"node_modules", ".git", ".matrix", "dist", "build", "tests", "__pycache__"})


def _should_skip(rel_posix: str, is_dir: bool) -> bool:
    parts = rel_posix.split("/")
    if any(p in SKIP_DIRS for p in parts) or rel_posix.startswith("apps/desktop/src/ui"):
        return True
    if not is_dir and (
        rel_posix.endswith((".db", ".db-wal", ".db-shm", ".log"))
        or ".test." in parts[-1]
    ):
        return True
    return False


def build_matrix_tarball(repo_root: Path, out_path: Path) -> Path:
    """Create a .tar.gz archive of Matrix CLI + server runtime with POSIX paths."""
    root = repo_root.resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(out_path, "w:gz") as tf:
        for rel in INCLUDE_PATHS:
            target = root / rel
            if not target.exists():
                continue
            if target.is_file():
                tf.add(target, arcname=Path(rel).as_posix(), recursive=False)
                continue
            for cur, dirs, files in os.walk(target):
                cur_path = Path(cur)
                rel_dir = cur_path.relative_to(root).as_posix()
                dirs[:] = [d for d in sorted(dirs) if not _should_skip(f"{rel_dir}/{d}", True)]
                for fname in sorted(files):
                    fpath = cur_path / fname
                    arc = fpath.relative_to(root).as_posix()
                    if not _should_skip(arc, False):
                        tf.add(fpath, arcname=arc, recursive=False)
    return out_path
