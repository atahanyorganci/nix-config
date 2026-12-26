#!/usr/bin/env python3
"""Bump Rex to the newest release on a track and regenerate its Nix options.

Two commands share this script, with the same arguments and file formats:

  rex-update     TRACK SOURCES OPTIONS   the CLI (`pkgs.rex`)
  rex-app-update TRACK SOURCES OPTIONS   Rex.app (`pkgs.rex-app`)

TRACK is `preview` or `stable`. SOURCES is the JSON file the package is built
from, OPTIONS the generated Nix module. Both are written only once the release
has been downloaded and its options generated, so a failed run changes neither.
The generator config block in OPTIONS is carried over.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

import app_options
import server_options
from nix_source import Config, read_config

BASE_URL = "https://blob.superlogical.com"
TRACKS = ("preview", "stable")
SPARKLE = "{http://www.andymatuschak.org/xml-namespaces/sparkle}"
APP_SYSTEM = "aarch64-darwin"

# Whole file names: the musl builds share os and arch with the glibc ones.
CLI_ARCHIVES = {
    "x86_64-linux": "rex-linux-amd64.tar.gz",
    "aarch64-linux": "rex-linux-arm64.tar.gz",
    "aarch64-darwin": "rex-darwin-arm64.zip",
}


class UpdateError(Exception):
    pass


def fetch(url: str):
    # The default urllib user agent is commonly blocked by CDNs.
    request = urllib.request.Request(url, headers={"User-Agent": "rex-update"})
    return urllib.request.urlopen(request, timeout=60)


def download(url: str, path: Path) -> str:
    """Save URL to PATH and return its SHA-256."""
    print(f"downloading {url}", file=sys.stderr)
    digest = hashlib.sha256()
    with fetch(url) as response, path.open("wb") as file:
        while chunk := response.read(1 << 20):
            digest.update(chunk)
            file.write(chunk)
    return digest.hexdigest()


class Cli:
    description = "Bump the Rex CLI and regenerate rex.server.settings."

    def newest(self, track: str) -> dict[str, Any]:
        with fetch(f"{BASE_URL}/api/releases/rex/{track}") as response:
            release = json.load(response)
        artifacts = {artifact["filename"]: artifact for artifact in release["artifacts"]}
        missing = [name for name in CLI_ARCHIVES.values() if name not in artifacts]
        if missing:
            raise UpdateError(f"{release['version']} has no {', '.join(missing)}")
        return {
            "version": release["version"],
            "systems": {
                system: {"url": artifacts[name]["downloadUrl"], "sha256": artifacts[name]["sha256"]}
                for system, name in CLI_ARCHIVES.items()
            },
        }

    def options(self, release: dict[str, Any], work: Path, config: Config) -> str:
        machine = {"arm64": "aarch64"}.get(platform.machine(), platform.machine())
        system = f"{machine}-{platform.system().lower()}"
        if system not in release["systems"]:
            raise UpdateError(f"Rex has no release for {system}, whose --help the options come from")
        source = release["systems"][system]
        archive = work / "archive"
        if download(source["url"], archive) != source["sha256"]:
            raise UpdateError(f"{source['url']} does not match its published checksum")
        if source["url"].endswith(".zip"):
            with zipfile.ZipFile(archive) as file:
                file.extract("rex", work)
        else:
            with tarfile.open(archive) as file:
                file.extract("rex", work, filter="data")
        rex = work / "rex"
        rex.chmod(0o755)
        # REX_LOADER runs the unpatched Linux binary where /lib64 is missing.
        loader = os.environ.get("REX_LOADER", "").split()
        return server_options.generate([*loader, str(rex)], release["version"], config)


class App:
    description = "Bump Rex.app and regenerate rex.settings."

    def newest(self, track: str) -> dict[str, Any]:
        with fetch(f"{BASE_URL}/public/rex-app/{track}-arm64/appcast.xml") as response:
            items = ET.parse(response).findall("./channel/item")
        if not items:
            raise UpdateError("the appcast lists no releases")
        newest = max(items, key=lambda item: int(item.findtext(f"{SPARKLE}version", "0")))
        build = newest.findtext(f"{SPARKLE}version")
        short = newest.findtext(f"{SPARKLE}shortVersionString")
        enclosure = newest.find("enclosure")
        if not build or not short or enclosure is None:
            raise UpdateError("the newest appcast item is incomplete")
        self.length = int(enclosure.attrib["length"])
        return {"version": f"{short}-{build}", "systems": {APP_SYSTEM: {"url": enclosure.attrib["url"]}}}

    def options(self, release: dict[str, Any], work: Path, config: Config) -> str:
        source = release["systems"][APP_SYSTEM]
        dmg = work / "Rex.dmg"
        # The appcast has no checksum, so it comes from the download.
        source["sha256"] = download(source["url"], dmg)
        if dmg.stat().st_size != self.length:
            raise UpdateError(f"{source['url']} is {dmg.stat().st_size} bytes, expected {self.length}")
        subprocess.run(["undmg", str(dmg)], cwd=work, check=True, stdout=subprocess.DEVNULL)
        return app_options.generate(work / "Rex.app", config)


COMMANDS = {"rex-update": Cli, "rex-app-update": App}


def urls(sources: dict[str, Any]) -> dict[str, str]:
    return {system: source["url"] for system, source in sources.get("systems", {}).items()}


def main() -> int:
    name = sys.argv[1]
    product = COMMANDS[name]()
    parser = argparse.ArgumentParser(prog=name, description=product.description)
    parser.add_argument("track", choices=TRACKS, help="release track to follow")
    parser.add_argument("sources", type=Path, help="sources file to write (JSON)")
    parser.add_argument("options", type=Path, help="option declarations to write (Nix)")
    args = parser.parse_args(sys.argv[2:])

    try:
        current = json.loads(args.sources.read_text()) if args.sources.exists() else {}
        sources = {"track": args.track, **product.newest(args.track)}
        # Release URLs are versioned and never change, so there is nothing to do.
        if args.options.exists() and current.get("track") == args.track and urls(current) == urls(sources):
            print(f"{name}: {sources['version']} is current")
            return 0
        config = read_config(args.options)
        with tempfile.TemporaryDirectory() as work:
            options = product.options(sources, Path(work), config)
        for path, text in ((args.sources, json.dumps(sources, indent=2) + "\n"), (args.options, options)):
            partial = path.with_name(f".{path.name}.partial")
            partial.write_text(text)
            os.replace(partial, path)
    except (UpdateError, OSError, KeyError, ValueError, RuntimeError, subprocess.CalledProcessError, ET.ParseError) as error:
        print(f"{name}: {args.track}: {type(error).__name__}: {error}", file=sys.stderr)
        return 1

    print(f"{name}: {current.get('version', 'none')} -> {sources['version']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
