#!/usr/bin/env python3
"""Fetch a pinned abook asset and produce a reproducible Codex plugin ZIP."""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import tempfile
from urllib.request import Request, urlopen
import zipfile

ROOT = Path(__file__).resolve().parent.parent
NAME = "codex-aurorix-agentbook"
PLUGIN = Path("plugins", NAME)
VENDOR = ROOT / PLUGIN / "vendor"
ABOOK_VERSION = "1.10.0"
SUMS_SHA256 = "d0c5f9271e5ddefdc9d5173dec9e8260a59920434f5740599c84c19e077b0738"
ASSET_SOURCE = f"https://github.com/Sharl210/abook/releases/download/v{ABOOK_VERSION}/"
TARGETS = {
    "android-arm64": "abook-aarch64-linux-android",
    "linux-x64": "abook-x86_64-unknown-linux-musl",
    "linux-arm64": "abook-aarch64-unknown-linux-musl",
    "windows-x64": "abook-x86_64-pc-windows-msvc.exe",
    "windows-arm64": "abook-aarch64-pc-windows-msvc.exe",
    "macos-x64": "abook-x86_64-apple-darwin",
    "macos-arm64": "abook-aarch64-apple-darwin",
}
WSL_TARGETS = {"wsl2-x64": "linux-x64", "wsl2-arm64": "linux-arm64"}
MAX_ASSET_BYTES = 32 * 1024 * 1024
RELEASE_METADATA = "aurorix-release.json"
BINARY_SUFFIXES = {".png", ".woff2"}

ROOT_FILES = (
    Path("LICENSE"),
    Path("README.md"),
    Path("NOTICE"),
    Path(".agents/plugins/marketplace.json"),
    Path("tools/merge-legacy-backup.py"),
)
PLUGIN_FILES = (
    Path("LICENSE"),
    Path("icon.svg"),
    Path("plugin.json"),
    Path("mcp.json"),
    Path("package.json"),
    Path("hooks/hooks.json"),
    Path("vendor/SHA256SUMS"),
)
PLUGIN_FOLDERS = {
    "assets": {".svg", ".png", ".woff2"},
    "lib": {".mjs", ".cjs", ".js", ".css", ".html", ".json"},
    "locale": {".json"},
    "scripts": {".mjs", ".cjs", ".sh", ".ps1", ".cmd", ".bat"},
    "skills": {".md", ".json", ".yaml", ".yml"},
    "web": {".mjs", ".js", ".css", ".html", ".svg", ".png", ".json", ".woff2"},
}


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def sums():
    source = (VENDOR / "SHA256SUMS").read_bytes().replace(b"\r\n", b"\n")
    if sha256(source) != SUMS_SHA256:
        raise ValueError("committed abook SHA256SUMS does not match the upstream pin")
    return {name: digest for digest, name in (line.split() for line in source.decode("ascii").splitlines())}


def backend_asset(target):
    return TARGETS[WSL_TARGETS.get(target, target)]


def asset_checksum(asset):
    if asset.endswith("-pc-windows-msvc.exe"):
        sidecar = clean_file(PLUGIN / "vendor" / (asset + ".sha256"))
        lines = sidecar.read_text(encoding="ascii").splitlines()
        if len(lines) != 2 or lines[1] != f"# abook v{ABOOK_VERSION}":
            raise ValueError(f"{asset} must be rebuilt for abook v{ABOOK_VERSION} via tools/build-windows-abook.py")
        match = re.fullmatch(r"([a-f0-9]{64})  " + re.escape(asset), lines[0])
        if match is None:
            raise ValueError(f"invalid Windows build checksum for {asset}")
        return match[1]
    return sums()[asset]


def verified(data, name, expected):
    if len(data) > MAX_ASSET_BYTES or sha256(data) != expected:
        raise ValueError(f"SHA-256 mismatch for {name}")
    return data


def load_asset(target, offline=False):
    name = backend_asset(target)
    if target.startswith("windows-") and not (VENDOR / name).is_file():
        raise ValueError(f"build {target} via tools/build-windows-abook.py before packaging")
    wanted = asset_checksum(name)
    destination = VENDOR / name
    if destination.is_symlink():
        raise ValueError(f"unexpected symlink: {destination}")
    if destination.is_file():
        verified(destination.read_bytes(), name, wanted)
        return destination
    if offline:
        raise ValueError(f"offline: missing {name}, use fetch first")
    request = Request(ASSET_SOURCE + name, headers={"User-Agent": f"{NAME}-packager"})
    with urlopen(request, timeout=45) as response:
        contents = verified(response.read(MAX_ASSET_BYTES + 1), name, wanted)
    descriptor, temporary = tempfile.mkstemp(prefix=".abook-", dir=VENDOR)
    try:
        with os.fdopen(descriptor, "wb") as file:
            file.write(contents)
        os.replace(temporary, destination)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return destination


def clean_file(relative):
    absolute = ROOT / relative
    if any(path.is_symlink() for path in (absolute, *absolute.parents) if path != ROOT.parent):
        raise ValueError(f"packaging symlink rejected: {relative.as_posix()}")
    if not absolute.is_file():
        raise ValueError(f"missing packaging file: {relative.as_posix()}")
    return absolute


def package_paths(asset):
    paths = list(ROOT_FILES)
    paths += [PLUGIN / relative for relative in PLUGIN_FILES]
    paths.append(PLUGIN / "vendor" / asset)
    if asset.endswith("-pc-windows-msvc.exe"):
        paths.append(PLUGIN / "vendor" / (asset + ".sha256"))
    documentation = ROOT / "docs"
    if documentation.is_dir():
        paths += [p.relative_to(ROOT) for p in documentation.glob("*.md") if not p.name.startswith(".")]
    for directory, suffixes in PLUGIN_FOLDERS.items():
        prefix = PLUGIN / directory
        for entry in (ROOT / prefix).rglob("*"):
            relative = entry.relative_to(ROOT)
            if entry.is_symlink():
                raise ValueError(f"packaging symlink rejected: {relative.as_posix()}")
            if (entry.is_file() and entry.suffix in suffixes
                    and not any(part.startswith(".") for part in relative.relative_to(prefix).parts)):
                paths.append(relative)
    return sorted(set(paths), key=lambda p: p.as_posix())


def package_bytes(relative, asset):
    contents = clean_file(relative).read_bytes()
    if relative.name != asset and relative.suffix not in BINARY_SUFFIXES:
        return contents.replace(b"\r\n", b"\n")
    return contents


def zip_entry(bundle, name, data):
    entry = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
    entry.create_system = 3
    entry.external_attr = 0o100644 << 16
    # Store bytes so GitHub's platform-specific compression libraries cannot change the ZIP.
    bundle.writestr(entry, data, compress_type=zipfile.ZIP_STORED)


def package_version():
    manifest = json.loads((ROOT / PLUGIN / "plugin.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    if manifest["name"] != NAME or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?", version):
        raise ValueError("invalid plugin identity or release version")
    return version


def metadata_for(target):
    asset = backend_asset(target)
    return {
        "name": NAME,
        "version": package_version(),
        "target": target,
        "runtime_target": WSL_TARGETS.get(target, target),
        "abook_version": ABOOK_VERSION,
        "abook_asset": asset,
        "abook_sha256": asset_checksum(asset),
    }


def assemble(target, output, offline=False):
    asset = load_asset(target, offline).name
    metadata = metadata_for(target)
    for required in ("scripts/agentbook.mjs", "lib/mcp.mjs", "lib/web-server.mjs", "lib/lifecycle.mjs", "web/mcp-memory.html"):
        clean_file(PLUGIN / required)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        for relative in package_paths(asset):
            zip_entry(bundle, relative.as_posix(), package_bytes(relative, asset))
        zip_entry(bundle, RELEASE_METADATA, (json.dumps(metadata, sort_keys=True, indent=2) + "\n").encode())
    contents = buffer.getvalue()
    output.mkdir(parents=True, exist_ok=True)
    archive = output / f"{NAME}-{metadata['version']}-{target}.zip"
    archive.write_bytes(contents)
    Path(str(archive) + ".sha256").write_bytes(f"{sha256(contents)}  {archive.name}\n".encode("ascii"))
    verify_package(archive, target)
    return archive


def verify_package(archive, target):
    contents = archive.read_bytes()
    expected_line = f"{sha256(contents)}  {archive.name}\n".encode("ascii")
    if Path(str(archive) + ".sha256").read_bytes() != expected_line:
        raise ValueError("package checksum does not match")
    asset = backend_asset(target)
    expected = metadata_for(target)
    files = package_paths(asset)
    with zipfile.ZipFile(io.BytesIO(contents)) as package:
        if package.namelist() != [*(p.as_posix() for p in files), RELEASE_METADATA]:
            raise ValueError("ZIP contains unexpected files or is missing package files")
        if package.testzip() is not None:
            raise ValueError("ZIP failed its internal integrity check")
        if json.loads(package.read(RELEASE_METADATA)) != expected:
            raise ValueError("package release metadata does not match")
        for relative in files:
            data = package.read(relative.as_posix())
            if relative.name == asset:
                verified(data, asset, expected["abook_sha256"])
            elif data != package_bytes(relative, asset):
                raise ValueError(f"ZIP contents do not match source: {relative.as_posix()}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["fetch", "build", "verify", "version"])
    parser.add_argument("--target", choices=[*TARGETS, *WSL_TARGETS])
    parser.add_argument("--out", type=Path, default=ROOT / "dist")
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    if args.action == "version":
        print(package_version())
        return
    if not args.target:
        parser.error("--target is required")
    if args.action == "fetch":
        print(load_asset(args.target, args.offline))
    elif args.action == "build":
        print(assemble(args.target, args.out, args.offline))
    elif args.action == "verify":
        if not args.archive:
            parser.error("--archive is required for verify")
        verify_package(args.archive, args.target)
        print(args.archive)


if __name__ == "__main__":
    main()
