#!/usr/bin/env python3
"""Generate `rex.settings` Home Manager options from the Rex.app binary.

Rex.app ships no settings schema, but its Swift reflection metadata describes
the settings store exactly: `RexMacOS.Settings` (and its siblings) are
`@Observable` classes holding an `NSUserDefaults`, with one backing field per
preference, e.g. `_tabStyle: RexMacOS.TabStyle`. This script joins three
sources taken from the app, so the options cannot drift from it:

  1. Preference keys: `Workspace.*` string literals in `__TEXT,__cstring`.
  2. Value types: fields of every type that owns an `NSUserDefaults`, from
     `ipsw swift-dump --demangle`.
  3. Enum cases: `enum X { case ... }` blocks from the same dump. Raw values
     live in `__cstring` (case names live in `__swift5_reflstr`). An enum
     with implicit raw values has every case name there; one with explicit
     raw values does not, and its kebab-case or snake_case forms are there
     instead (`topLeft` is persisted as "top-left").

Usage:
  app_options.py --app Rex.app --out FILE [--check]

The generator config in the output file holds what the app does not say: which
settings to skip, which field stores a setting named differently, and the
descriptions.

`ipsw` must be on PATH (the flake packages provide it).

`--check` regenerates in memory and exits 1 if FILE differs.
"""

from __future__ import annotations

import argparse
import plistlib
import re
import struct
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

from nix_source import Config, format_nix, nix_attr, nix_string, read_config, write_or_check

REGENERATE_HINT = "nix run .#rex-app-generate-options"
KEY_PREFIX = "Workspace."

# Backing-field prefixes the app uses for computed wrappers around a stored
# value (`_storedInterfaceStyle` backs `interfaceStyle`).
FIELD_PREFIXES = ("stored", "persisted", "is")

# Swift scalar types and the Nix type that `defaults` can round-trip for them.
SCALARS = {
    "Swift.Bool": "bool",
    "Bool": "bool",
    "Double": "float",
    "Float": "float",
    "nominal type descriptor for CGFloat": "float",
    "Int": "int",
    "nominal type descriptor for UInt64": "int",
    "String": "str",
}


# --------------------------------------------------------------------------
# Mach-O: read the C-string literals without depending on otool/strings.
# --------------------------------------------------------------------------

CPU_TYPE_ARM64 = 0x0100000C
LC_SEGMENT_64 = 0x19


def cstrings(binary: Path) -> set[str]:
    data = binary.read_bytes()
    base = 0
    magic = struct.unpack_from(">I", data, 0)[0]
    if magic == 0xCAFEBABE:  # universal binary: pick the arm64 slice
        (count,) = struct.unpack_from(">I", data, 4)
        for index in range(count):
            cputype, _, offset, _, _ = struct.unpack_from(">iiIII", data, 8 + index * 20)
            if cputype == CPU_TYPE_ARM64:
                base = offset
                break
        else:
            raise SystemExit(f"{binary}: no arm64 slice")
    magic, _, _, _, ncmds, _, _, _ = struct.unpack_from("<IiiIIIII", data, base)
    if magic != 0xFEEDFACF:
        raise SystemExit(f"{binary}: not a 64-bit Mach-O file")
    offset = base + 32
    for _ in range(ncmds):
        cmd, cmdsize = struct.unpack_from("<II", data, offset)
        if cmd == LC_SEGMENT_64:
            nsects = struct.unpack_from("<I", data, offset + 64)[0]
            for index in range(nsects):
                sect = offset + 72 + index * 80
                sectname = data[sect : sect + 16].rstrip(b"\0")
                segname = data[sect + 16 : sect + 32].rstrip(b"\0")
                if (segname, sectname) == (b"__TEXT", b"__cstring"):
                    size = struct.unpack_from("<Q", data, sect + 40)[0]
                    fileoff = struct.unpack_from("<I", data, sect + 48)[0]
                    raw = data[base + fileoff : base + fileoff + size]
                    return {s.decode("utf-8", "replace") for s in raw.split(b"\0") if s}
        offset += cmdsize
    raise SystemExit(f"{binary}: no __TEXT,__cstring section")


# --------------------------------------------------------------------------
# Swift metadata, as printed by `ipsw swift-dump --demangle`.
# --------------------------------------------------------------------------


@dataclass
class SwiftType:
    kind: str  # struct | class | enum
    name: str
    fields: dict[str, str] = field(default_factory=dict)
    # Enum cases: name -> associated payload type, or None for a bare case.
    cases: dict[str, str | None] = field(default_factory=dict)


TYPE_RE = re.compile(r"^(struct|class|enum) ([^\s{:]+)")
FIELD_RE = re.compile(r"^\s+(?:var|let) (\w+): (.+?)\s*$")
CASE_RE = re.compile(r"^\s+case (\w+)(?:: (.+?))?\s*$")


def parse_swift_dump(text: str) -> dict[str, SwiftType]:
    types: dict[str, SwiftType] = {}
    current: SwiftType | None = None
    for line in text.splitlines():
        if match := TYPE_RE.match(line):
            current = types.setdefault(match[2], SwiftType(match[1], match[2]))
        elif line.startswith("}"):
            current = None
        elif current is None:
            continue
        elif match := FIELD_RE.match(line):
            current.fields.setdefault(match[1], match[2])
        elif current.kind == "enum" and (match := CASE_RE.match(line)):
            current.cases.setdefault(match[1], match[2])
    return types


def normalize_field(name: str) -> str:
    name = name.lstrip("_")
    for prefix in FIELD_PREFIXES:
        rest = name[len(prefix) :]
        if name.startswith(prefix) and rest[:1].isupper():
            return rest[0].lower() + rest[1:]
    return name


def settings_fields(types: dict[str, SwiftType]) -> dict[str, str]:
    """Normalized field name -> Swift type, for defaults owners."""
    found: dict[str, str] = {}
    for swift_type in types.values():
        if "NSUserDefaults" not in swift_type.fields.values():
            continue
        for name, type_name in swift_type.fields.items():
            found.setdefault(normalize_field(name), type_name)
    return found


# --------------------------------------------------------------------------
# Swift type -> Nix type.
# --------------------------------------------------------------------------


def kebab(name: str) -> str:
    return re.sub(r"(?<=[a-z0-9])([A-Z])", r"-\1", name).lower()


def snake(name: str) -> str:
    return re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name).lower()


def enum_values(enum: SwiftType, literals: set[str]) -> list[str]:
    cases = list(enum.cases)
    # Implicit raw values first: a kebab form can exist in `__cstring` for
    # unrelated reasons ("terminal-foreground" is also a design-token name).
    for transform in (str, kebab, snake):
        values = [transform(case) for case in cases]
        if all(value in literals for value in values):
            return values
    print(f"warning: {enum.name}: raw values not found, using case names", file=sys.stderr)
    return cases


@dataclass
class Resolved:
    nix: str | None  # rendered `types.*` expression, or None when unsupported
    reason: str = ""


def resolve(type_name: str, types: dict[str, SwiftType], literals: set[str]) -> Resolved:
    bare = re.sub(r"\s*\?$", "", type_name)
    if bare in SCALARS:
        return Resolved(f"types.{SCALARS[bare]}")
    if bare == "[String]":
        return Resolved("types.listOf types.str")
    swift_type = types.get(bare)
    if swift_type is None:
        return Resolved(None, "The app does not describe the type")
    if swift_type.kind != "enum":
        return Resolved(None, "Stored in an encoded form rather than as a plain value")
    if not swift_type.cases:
        return Resolved(None, "The app does not describe the type")
    if any(payload is not None for payload in swift_type.cases.values()):
        return Resolved(None, "A choice that can carry extra data, so its values are not fixed")
    values = " ".join(nix_string(value) for value in enum_values(swift_type, literals))
    return Resolved(f"types.enum [{values}]")


# --------------------------------------------------------------------------
# Emit Nix.
# --------------------------------------------------------------------------


@dataclass
class Option:
    name: str  # defaults key without the prefix, e.g. experiments.usesNewQuickSwitcher
    nix: str
    description: str | None


def describe_name(name: str) -> str:
    """`quickTerminalHidesOnFocusLoss` -> "Quick terminal hides on focus loss"."""
    words = re.sub(r"(?<=[a-z0-9])([A-Z])", lambda match: " " + match[1].lower(), name.rsplit(".", 1)[-1])
    return f"{words[0].upper()}{words[1:]} (described only by its name)."


def render_option(name: str, option: Option, depth: int) -> str:
    pad = "  " * depth
    nix = option.nix
    description = option.description or describe_name(option.name)
    lines = [
        f"{pad}{nix_attr(name)} = mkOption {{",
        f"{pad}  type = types.nullOr ({nix});",
        f"{pad}  default = null;",
    ]
    if nix == "types.float":
        # `defaults` keeps ints and reals apart; the app reads these as Double,
        # so accept `12` from Nix and write it as `12.0`.
        lines[1] = f"{pad}  type = types.nullOr types.number;"
        lines.append(f"{pad}  apply = value: if value == null then null else value * 1.0;")
    lines.append(f"{pad}  description = {nix_string(description)};")
    lines.append(f"{pad}}};")
    return "\n".join(lines)


def render_tree(tree: dict, depth: int) -> str:
    out = []
    for name in sorted(tree, key=str.lower):
        node = tree[name]
        if isinstance(node, Option):
            out.append(render_option(name, node, depth))
            continue
        pad = "  " * depth
        out.append(
            f"{pad}{nix_attr(name)} = mkOption {{\n"
            f"{pad}  type = types.submodule {{\n"
            f"{pad}    options = {{\n{render_tree(node, depth + 3)}\n{pad}    }};\n"
            f"{pad}  }};\n"
            f"{pad}  default = {{}};\n"
            f"{pad}  description = {nix_string(f'Settings under `{KEY_PREFIX}{name}.`.')};\n"
            f"{pad}}};"
        )
    return "\n".join(out)


def emit(app_version: str, config: Config, options: list[Option], untyped: dict[str, list[str]]) -> str:
    tree: dict = {}
    for option in options:
        node = tree
        *parents, leaf = option.name.split(".")
        for parent in parents:
            node = node.setdefault(parent, {})
        node[leaf] = option
    header = [
        "# Generated by modules/pkgs/rex-update/app_options.py. Only edit the generator",
        "# config below; anything else is overwritten.",
        "#",
        f"# Source: Rex.app {app_version} (Swift metadata of Contents/MacOS/Rex)",
        f"# Regenerate: {REGENERATE_HINT}",
        "#",
        config.block,
        "#",
        "# Settings without an option",
        "#",
        "# Rex.app also mentions the settings below, but not what values they take, so",
        "# they cannot be typed options. They are listed for two reasons:",
        "#",
        "#   - `rex.extraSettings` can still set them by their full key, for example",
        '#     `"Workspace.sshAgentChoice" = "gpg-agent"`, if you know a valid value.',
        "#   - If a new release moves a setting here, its option is gone. The diff of",
        "#     this list then explains the evaluation error.",
    ]
    for reason in sorted(untyped):
        header += ["#", f"# {reason}:", *(f"#   {KEY_PREFIX}{name}" for name in sorted(untyped[reason], key=str.lower))]
    body = render_tree(tree, 5)
    description = (
        f"Rex.app preferences, written to the `com.superlogical.rex` defaults domain under `{KEY_PREFIX}`. "
        "Unset options are left out, so Rex uses its default."
    )
    return (
        "\n".join(header)
        + "\n\n{\n  flake.modules.homeManager.rex = {lib, ...}: let\n    inherit (lib) mkOption types;\n  in {\n"
        + "    options.rex.settings = mkOption {\n      type = types.submodule {\n        options = {\n"
        + body
        + "\n        };\n      };\n      default = {};\n"
        + f"      description = {nix_string(description)};\n"
        + "    };\n  };\n}\n"
    )


# --------------------------------------------------------------------------


def generate(app: Path, config: Config) -> str:
    binary = app / "Contents" / "MacOS" / "Rex"
    info = plistlib.loads((app / "Contents" / "Info.plist").read_bytes())
    app_version = f"{info['CFBundleShortVersionString']} ({info['CFBundleVersion']})"

    literals = cstrings(binary)
    keys = sorted(
        s for s in literals if re.fullmatch(r"Workspace(\.[a-z][A-Za-z0-9]*)+", s) and not s.endswith(".swift")
    )

    # ipsw prints a non-fatal precache warning for some newer descriptor kinds
    # on stderr; the dump on stdout is still complete. No `check=True`: output
    # is captured, so a raised CalledProcessError would hide ipsw's stderr.
    dump = subprocess.run(["ipsw", "swift-dump", "--demangle", str(binary)], capture_output=True, text=True)
    if dump.returncode != 0 or not dump.stdout:
        raise RuntimeError(f"ipsw swift-dump failed: {dump.stderr}")
    types = parse_swift_dump(dump.stdout)
    fields = settings_fields(types)

    options: list[Option] = []
    untyped: dict[str, list[str]] = {}
    names = [key.removeprefix(KEY_PREFIX) for key in keys]
    for name in names:
        if name in config.skip:
            continue
        leaf = name.rsplit(".", 1)[-1]
        type_name = fields.get(config.aliases.get(name, leaf))
        if type_name is None:
            untyped.setdefault("No stored value found, often because the setting was retired or renamed", []).append(name)
            continue
        resolved = resolve(type_name, types, literals)
        if resolved.nix is None:
            untyped.setdefault(resolved.reason, []).append(name)
            continue
        options.append(Option(name, resolved.nix, config.descriptions.get(name)))

    config.report(names, [option.name for option in options if option.description is None])
    count = sum(map(len, untyped.values()))
    print(f"rex-app: {len(options)} options, {count} untyped, from Rex.app {app_version}", file=sys.stderr)
    return format_nix(emit(app_version, config, options, untyped))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--app", required=True, type=Path, help="path to Rex.app")
    parser.add_argument("--out", required=True, type=Path, help="generated Nix file")
    parser.add_argument("--check", action="store_true", help="fail if --out is out of date")
    args = parser.parse_args()
    return write_or_check(generate(args.app, read_config(args.out)), args.out, args.check, REGENERATE_HINT)


if __name__ == "__main__":
    sys.exit(main())
