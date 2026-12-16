#!/usr/bin/env python3
"""Compile the pinned abook source with its Windows file-sync fix."""

import argparse
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import platform
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
from urllib.request import Request, urlopen


ABOOK_VERSION = "1.10.0"
ABOOK_COMMIT = "e01ac4183549220987e6061d70cc37664e72ab7b"
ARCHIVE_SHA256 = "aa46ea6778959e83cbde4cb923c627eb049eb186bce6a9e539d87eff2173e258"
ARCHIVE_URL = f"https://codeload.github.com/Sharl210/abook/tar.gz/{ABOOK_COMMIT}"
MAX_ARCHIVE_BYTES = 8 * 1024 * 1024
RUST_VERSION = "1.96.0"
TARGETS = {
    "windows-x64": ("x86_64", 0x8664, {"AMD64", "X86_64"}),
    "windows-arm64": ("aarch64", 0xAA64, {"ARM64", "AARCH64"}),
}
CARGO_INPUTS = {"Cargo.toml", "Cargo.lock", "build.rs"}
ORIGINAL_SYNC = b"    fs::File::open(&tmp)?.sync_all()?;"
FIXED_SYNC = b"    fs::OpenOptions::new().write(true).open(&tmp)?.sync_all()?;"


def source_archive():
    request = Request(ARCHIVE_URL, headers={"User-Agent": "codex-aurorix-agentbook-abook-builder"})
    with urlopen(request, timeout=60) as response:
        data = response.read(MAX_ARCHIVE_BYTES + 1)
    if len(data) > MAX_ARCHIVE_BYTES or sha256(data).hexdigest() != ARCHIVE_SHA256:
        raise ValueError("Pinned abook source archive SHA-256 mismatch")
    return data


def prepare_source(data, source):
    prefix = f"abook-{ABOOK_COMMIT}/"
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for member in archive:
            if not member.name.startswith(prefix):
                continue
            name = member.name.removeprefix(prefix)
            if name not in CARGO_INPUTS and not (name.startswith("src/") and name.endswith(".rs")):
                continue
            parts = name.split("/")
            if not member.isfile() or any(not re.fullmatch(r"[A-Za-z0-9_.-]+", part) or part in {".", ".."} for part in parts):
                raise ValueError(f"Unexpected abook source entry: {member.name}")
            destination = source.joinpath(*parts)
            destination.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(member) as contents, destination.open("xb") as output:
                shutil.copyfileobj(contents, output)

    for name in CARGO_INPUTS | {"src/main.rs", "src/util.rs"}:
        if not (source / name).is_file():
            raise ValueError(f"Pinned abook source is missing {name}")
    util = source / "src/util.rs"
    original = util.read_bytes()
    if original.count(ORIGINAL_SYNC) != 1:
        raise ValueError("abook regular-file sync no longer matches the pinned patch")
    # Windows FlushFileBuffers needs GENERIC_WRITE. The other syncs were audited:
    # the remaining regular-file handles are already writable. Legacy migration
    # and transaction code separately attempts to sync parent directories and
    # is outside the plugin's six-plane read/write, attachment, and vault paths.
    util.write_bytes(original.replace(ORIGINAL_SYNC, FIXED_SYNC, 1))


def rust_environment(work):
    flags = [f"--remap-path-prefix={work}=abook-build", "-Ctarget-feature=+crt-static", "-Clink-arg=/Brepro"]
    env = os.environ.copy()
    for key in ("CARGO_BUILD_RUSTC", "CARGO_BUILD_RUSTC_WRAPPER", "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
                "RUSTC", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "RUSTFLAGS", "RUSTDOCFLAGS"):
        env.pop(key, None)
    # build.rs prefers this release tag over ambient checkout metadata.
    env["GITHUB_REF_NAME"] = f"v{ABOOK_VERSION}"
    env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(flags)
    env["CARGO_INCREMENTAL"] = "0"
    return env


def ensure_rustup(triple, work, env):
    rustup = shutil.which("rustup")
    if not rustup:
        raise RuntimeError("Install Rustup and the native Microsoft C++ Build Tools first")
    toolchain = f"{RUST_VERSION}-{triple}"
    launcher = [rustup, "run", toolchain]
    version = subprocess.run(
        [*launcher, "rustc", "-vV"], cwd=work, env=env, capture_output=True, text=True, timeout=30,
    )
    if version.returncode != 0:
        subprocess.run(
            [rustup, "toolchain", "install", toolchain, "--profile", "minimal"],
            cwd=work, env=env, check=True, stdout=sys.stderr, timeout=600,
        )
        version = subprocess.run(
            [*launcher, "rustc", "-vV"], cwd=work, env=env, check=True,
            capture_output=True, text=True, timeout=30,
        )
    facts = dict(line.split(": ", 1) for line in version.stdout.splitlines() if ": " in line)
    if facts.get("host") != triple or facts.get("release") != RUST_VERSION:
        raise RuntimeError(f"Expected Rust {RUST_VERSION} for {triple}")
    return launcher


def verify_pe(contents, machine):
    if len(contents) < 64 or contents[:2] != b"MZ":
        raise ValueError("abook build output is not a Windows executable")
    (offset,) = struct.unpack_from("<I", contents, 60)
    if offset + 6 > len(contents) or contents[offset:offset + 4] != b"PE\0\0":
        raise ValueError("Invalid PE signature in abook build output")
    (actual_machine,) = struct.unpack_from("<H", contents, offset + 4)
    if actual_machine != machine:
        raise ValueError(f"Expected PE machine 0x{machine:04x}, got 0x{actual_machine:04x}")


def check_abook(executable, arch, work):
    book_root = work / "smoke-book"

    def command(*args, body=None):
        result = subprocess.run(
            [str(executable), *args], input=body, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            cwd=work, timeout=30,
        )
        if result.returncode:
            details = (result.stderr or result.stdout).decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"abook smoke failed for {' '.join(args[:2])}: {details}")
        return json.loads(result.stdout)

    version = command("version", "--json")
    if (version.get("version"), version.get("os"), version.get("arch")) != (ABOOK_VERSION, "windows", arch):
        raise ValueError(f"Unexpected abook identity: {version}")
    flags = ("--json", "--root", str(book_root))
    command("memory", "init", *flags)
    initial = "First Windows test line\nAnother line \N{SNOWMAN}\n".encode("utf-8")
    record = command("memory", "write", "--plane", "explicit", "--title", "Windows smoke",
                     "--body-file", "-", *flags, body=initial)
    changed = command("memory", "update", "--id", record["id"], "--expect-revision", str(record["revision"]),
                      "--title", "Updated Windows smoke", *flags)
    current = command("memory", "read", "--id", record["id"], *flags)
    if current["title"] != "Updated Windows smoke" or current["revision"] != changed["revision"] or current["content"] != initial.decode("utf-8"):
        raise ValueError("Fresh Windows memory init, write, and update did not round-trip")


def publish_file(path, contents):
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".abook-")
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(contents)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def build(target, output):
    arch, machine, hosts = TARGETS[target]
    if sys.platform != "win32" or platform.machine().upper() not in hosts:
        raise RuntimeError(f"{target} requires native Windows on {arch} with Microsoft C++ Build Tools")
    triple = f"{arch}-pc-windows-msvc"
    with tempfile.TemporaryDirectory(prefix="aurorix-abook-") as temporary:
        work = Path(temporary).resolve()
        source = work / "source"
        target_dir = work / "target"
        prepare_source(source_archive(), source)
        env = rust_environment(work)
        launcher = ensure_rustup(triple, work, env)
        subprocess.run(
            [*launcher, "cargo", "fetch", "--locked", "--target", triple],
            cwd=source, env=env, check=True, stdout=sys.stderr, timeout=300,
        )
        subprocess.run(
            [*launcher, "cargo", "build", "--release", "--frozen", "--target", triple,
             "--target-dir", str(target_dir)],
            cwd=source, env=env, check=True, stdout=sys.stderr, timeout=600,
        )
        executable = target_dir / triple / "release/abook.exe"
        contents = executable.read_bytes()
        verify_pe(contents, machine)
        check_abook(executable, arch, work)

    name = f"abook-{triple}.exe"
    digest = f"{sha256(contents).hexdigest()}  {name}\n"
    output.mkdir(parents=True, exist_ok=True)
    publish_file(output / name, contents)
    provenance = f"# abook v{ABOOK_VERSION}\n"
    publish_file(output / f"{name}.sha256", (digest + provenance).encode("ascii"))
    print(digest, end="")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=TARGETS, required=True)
    parser.add_argument("--out", "--out-dir", required=True, type=Path)
    args = parser.parse_args()
    try:
        build(args.target, args.out)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, tarfile.TarError) as error:
        parser.exit(1, f"abook build failed: {error}\n")


if __name__ == "__main__":
    main()
