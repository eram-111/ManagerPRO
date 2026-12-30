"""Check Git author and committer privacy without displaying names or emails."""

import argparse
from pathlib import Path
import re
import subprocess
import sys


def git(*args):
    return subprocess.check_output(
        ["git", *args], cwd=Path(__file__).resolve().parents[1],
        text=True, encoding="utf-8", errors="replace", stderr=subprocess.PIPE,
    ).rstrip("\n")


def matches(name, email):
    # GitHub issues both numeric-ID and legacy username-only noreply addresses.
    address = re.fullmatch(r"(?:[0-9]+\+)?([a-z0-9-]+)@users\.noreply\.github\.com",
                           email, re.IGNORECASE | re.ASCII)
    return bool(address and name.casefold() == address[1].casefold())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--all", action="store_true",
                        help="Check all local refs including fetched remote branches and tags")
    args = parser.parse_args()
    failures = 0
    for field in ("AUTHOR", "COMMITTER"):
        identity = git("var", f"GIT_{field}_IDENT")
        parts = re.fullmatch(r"(.+) <([^<>]+)> \d+ [+-]\d{4}", identity)
        if not parts or not matches(*parts.groups()):
            print(f"Check the current Git {field.lower()} identity.")
            failures += 1

    # Lowercase placeholders inspect the recorded fields without .mailmap aliases.
    history = git("log", "--format=%h%x00%an%x00%ae%x00%cn%x00%ce",
                  "--all" if args.all else "HEAD").splitlines()
    for row in history:
        commit, author, author_email, committer, committer_email = row.split("\0")
        for role, name, email in (("author", author, author_email),
                                  ("committer", committer, committer_email)):
            if not matches(name, email):
                print(f"Check {role} on commit {commit}.")
                failures += 1
    if failures:
        print("Use your GitHub handle and matching GitHub noreply address. See README.md.")
        return 1
    print(f"Identity format OK for this checkout and {len(history)} commits.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError):
        sys.exit("Could not verify Git identity or history. Check this checkout before committing.")
