#!/usr/bin/env python3
"""Describe an OpenPGP public key, as GnuPG reads it.

  gpg_key_info.py KEY OUT

Writes info.json, public.asc and ssh.pub to the directory OUT. Subkeys are
listed by role, so two usable subkeys with the same role are an error; revoked
ones are left out.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

ROLES = {"c": "certify", "s": "sign", "e": "encrypt", "a": "authenticate"}


class KeyInfoError(Exception):
    """The key cannot be described."""


def gpg(home: Path, *args: str) -> str:
    command = ["gpg", "--homedir", str(home), "--batch", "--quiet", *args]
    return subprocess.run(command, check=True, stdout=subprocess.PIPE, encoding="utf-8").stdout


def timestamp(seconds: str) -> str | None:
    return datetime.fromtimestamp(int(seconds), UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if seconds else None


def parse_user_id(field: str) -> dict[str, str]:
    user_id = field.replace(r"\x3a", ":")
    match = re.fullmatch(r"(?P<name>.*[^ ]) *<(?P<email>[^<>]+)>", user_id)
    if match is None:
        raise KeyInfoError(f"user ID is not `Name <email>`: {user_id}")
    return match.groupdict()


def describe(records: str) -> dict[str, Any]:
    """Parse `gpg --with-colons --with-keygrip --list-keys` (GnuPG's doc/DETAILS)."""
    primaries: list[dict[str, Any]] = []
    subkeys: dict[str, dict[str, Any]] = {}
    user_ids: list[dict[str, str]] = []
    key: dict[str, Any] = {}  # the one `fpr` and `grp` records describe

    for record in records.splitlines():
        kind, *fields = record.split(":")
        if kind in ("pub", "sub"):
            revoked = fields[0] == "r"
            key = {
                "keyId": fields[3],
                "algorithm": fields[15],
                "created": timestamp(fields[4]),
                "expires": timestamp(fields[5]),
            }
            if kind == "pub":
                if revoked:
                    raise KeyInfoError("the key is revoked")
                primaries.append(key)
            elif not revoked:
                # Upper-case letters sum up the whole key; only a `pub` has them.
                for role in (ROLES[letter] for letter in fields[10] if letter in ROLES):
                    if role in subkeys:
                        raise KeyInfoError(f"two subkeys have the same role: {role}")
                    subkeys[role] = key
        elif kind == "fpr":
            key["fingerprint"] = fields[8]
        elif kind == "grp":
            key["keygrip"] = fields[8]
        elif kind == "uid" and fields[0] != "r":
            user_ids.append(parse_user_id(fields[8]))

    if len(primaries) != 1:
        raise KeyInfoError(f"expected one public key, found {len(primaries)}")
    if not user_ids:
        raise KeyInfoError("the key has no user ID")
    if "authenticate" not in subkeys:
        raise KeyInfoError("the key has no authentication subkey")
    # GnuPG lists the primary user ID first.
    return {**user_ids[0], "userIds": user_ids, "primary": primaries[0], "subkeys": subkeys}


def main() -> None:
    parser = argparse.ArgumentParser(description="Describe an OpenPGP public key.")
    parser.add_argument("key", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()

    with tempfile.TemporaryDirectory() as directory:
        home = Path(directory)
        gpg(home, "--import", str(args.key))
        info = describe(gpg(home, "--with-colons", "--with-keygrip", "--list-keys"))
        # A trailing `!` selects exactly that subkey. The comment is dropped.
        exported = gpg(home, "--export-ssh-key", info["subkeys"]["authenticate"]["fingerprint"] + "!")
        info["sshPublicKey"] = " ".join(exported.split()[:2])

    args.out.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(args.key, args.out / "public.asc")
    (args.out / "ssh.pub").write_text(info["sshPublicKey"] + "\n", encoding="utf-8")
    (args.out / "info.json").write_text(json.dumps(info, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    try:
        main()
    except (KeyInfoError, subprocess.CalledProcessError) as error:
        sys.exit(f"gpg-key-info: {error}")
