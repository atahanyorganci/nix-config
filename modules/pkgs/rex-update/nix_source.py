"""Helpers shared by the generators of Nix option declarations."""

from __future__ import annotations

import re
import subprocess
import sys
import tomllib
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path

CONFIG_BEGIN = "# --- generator config: edit by hand, kept when regenerating ---"
CONFIG_END = "# --- end of generator config ---"


@dataclass
class Config:
    """The hand-written block of a generated file, TOML inside Nix comments."""

    block: str = f"{CONFIG_BEGIN}\n{CONFIG_END}"
    skip: dict[str, str] = field(default_factory=dict)  # setting -> why it is no option
    aliases: dict[str, str] = field(default_factory=dict)  # setting -> field that stores it
    descriptions: dict[str, str] = field(default_factory=dict)

    def report(self, known: Iterable[str], undescribed: list[str]) -> None:
        """Point out what a new release needs changed in the block."""
        stale = sorted({*self.skip, *self.aliases, *self.descriptions} - set(known))
        if stale:
            print(f"config entries without a setting: {', '.join(stale)}", file=sys.stderr)
        if undescribed:
            print(f"options without a description: {', '.join(undescribed)}", file=sys.stderr)


def read_config(out: Path) -> Config:
    if not out.exists():
        print(f"{out} does not exist, starting with an empty generator config", file=sys.stderr)
        return Config()
    text = out.read_text()
    if text.count(CONFIG_BEGIN) != 1 or text.count(CONFIG_END) != 1:
        # Going on would drop the block and turn skipped settings into options.
        raise ValueError(f"{out} has no intact generator config block")
    body = text[text.index(CONFIG_BEGIN) + len(CONFIG_BEGIN) : text.index(CONFIG_END)]
    tables = tomllib.loads("\n".join(re.sub(r"^# ?", "", line) for line in body.splitlines()))
    if unknown := tables.keys() - {"skip", "aliases", "descriptions"}:
        raise ValueError(f"{out}: unknown generator config: {', '.join(sorted(unknown))}")
    return Config(block=CONFIG_BEGIN + body + CONFIG_END, **tables)


def nix_string(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("${", "\\${") + '"'


def nix_attr(name: str) -> str:
    return name if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_'-]*", name) else nix_string(name)


def format_nix(source: str) -> str:
    # Formatted like the rest of the repository, so `nix fmt` leaves it alone.
    formatted = subprocess.run(["alejandra", "-q", "-"], input=source, capture_output=True, text=True)
    if formatted.returncode != 0:
        raise RuntimeError(f"alejandra failed: {formatted.stderr}")
    return formatted.stdout


def write_or_check(source: str, out: Path, check: bool, regenerate: str) -> int:
    if not check:
        out.write_text(source)
        return 0
    if out.exists() and out.read_text() == source:
        return 0
    print(f"{out} is out of date; run `{regenerate}`", file=sys.stderr)
    return 1
