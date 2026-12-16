#!/usr/bin/env python3
"""Merge an AgentsBook ZIP into an offline Aurorix library. See --help."""

import argparse
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
import hmac
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unicodedata
from zipfile import BadZipFile, ZipFile

PLANES = ("soul", "rules", "profile", "explicit", "long_term", "episodic")
RECORD_PLANES = (*PLANES, "tombstones")
MARKER = "abook.memory.layout.v1"
ALIASES = "legacy_aliases.jsonl"
ATTACHMENT_SUFFIXES = ("-refs", "-ref", "-references", "-assets", "-files")
LOCK_NAME = ".aurorix-merge.advisory"
TRANSACTION_PREFIX = ".aurorix-merge-"
MAX_MEMBERS = 100_000
MAX_UNPACKED_BYTES = 4 * 1024 ** 3
CHUNK_SIZE = 1024 ** 2
IDENTIFIER = re.compile(r"[A-Za-z0-9_-]{1,160}")
SEALED_NAME = re.compile(r"[0-9a-f]{16}")
RECEIPT = re.compile(r"[0-9a-f]{64}")


class MergeError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise MergeError(message)


def json_bytes(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def file_hash(path):
    with path.open("rb") as stream:
        return sha256_stream(stream)


def sha256_stream(stream):
    digest = sha256()
    for chunk in iter(lambda: stream.read(CHUNK_SIZE), b""):
        digest.update(chunk)
    return digest.hexdigest()


def fold(path):
    return unicodedata.normalize("NFC", path).casefold()


def checked_parts(name):
    parts = name.removesuffix("/").split("/")
    require(len(parts) <= 128, "路径层级过深")
    for part in parts:
        require(
            part and part not in (".", "..") and not re.search(r'[\\/:<>|"*?\x00-\x1f]|[ .]$', part)
            and not re.match(r"^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)", part, re.I)
            and len(part.encode("utf-8")) <= 255,
            "发现不可移植或越界的路径",
        )
    return parts


def in_scope(parts):
    if len(parts) == 1:
        return parts[0] in (MARKER, ALIASES, "planes", "vault")
    if parts[0] == "vault":
        return True
    return (
        parts[0] == "planes"
        and parts[1] in RECORD_PLANES
        and (len(parts) == 2 or parts[2] == "records")
    )


def sync_dir(path):
    if os.name == "nt":
        return
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_private(path, chunks):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as target:
        for chunk in chunks:
            target.write(chunk)
        target.flush()
        os.fsync(target.fileno())


def create_private_tree(source, target):
    target.mkdir(mode=0o700)
    copy_files(source, target, tree_manifest(source))


def copy_files(source, target, manifest):
    for name, entry in manifest.items():
        destination = target / name
        if entry[0] == "directory":
            destination.mkdir(parents=True, exist_ok=True, mode=0o700)
            continue
        original = source / name
        with original.open("rb") as stream:
            write_private(destination, iter(lambda: stream.read(CHUNK_SIZE), b""))
        os.utime(destination, ns=(entry[3], entry[3]))


def tree_manifest(root):
    require(root.is_dir() and not root.is_symlink(), "库根必须是真实目录")
    manifest = {}
    names = set()

    def visit(directory):
        for path in sorted(directory.iterdir(), key=lambda p: p.name):
            relative = path.relative_to(root).as_posix()
            checked_parts(relative)
            require(fold(relative) not in names, "发现跨平台重名的库路径")
            names.add(fold(relative))
            meta = path.lstat()
            if stat.S_ISDIR(meta.st_mode):
                manifest[relative] = ("directory",)
                visit(path)
            else:
                require(
                    stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1,
                    "库内含符号链接、硬链接或特殊文件",
                )
                manifest[relative] = ("file", meta.st_size, file_hash(path), meta.st_mtime_ns)
    visit(root)
    return manifest


def digest_manifest(manifest):
    return sha256(json_bytes(manifest)).hexdigest()


def unpack_zip(archive, stage):
    members = archive.infolist()
    require(0 < len(members) <= MAX_MEMBERS, "ZIP 条目数量超出上限")
    require(sum(item.file_size for item in members) <= MAX_UNPACKED_BYTES, "ZIP 解压体积超出 4 GiB 上限")
    paths = {}
    explicit = set()

    for item in members:
        parts = checked_parts(item.orig_filename)
        require(
            item.orig_filename == item.filename
            and not (item.flag_bits & 1)
            and stat.S_IFMT(item.external_attr >> 16) in
            ((0, stat.S_IFDIR) if item.is_dir() else (0, stat.S_IFREG)),
            "ZIP 含加密、符号链接或特殊条目",
        )
        key = "/".join(parts)
        require(fold(key) not in explicit, "ZIP 含重复路径")
        explicit.add(fold(key))
        for index in range(1, len(parts) + 1):
            name = "/".join(parts[:index])
            is_dir = index < len(parts) or item.is_dir()
            require(paths.setdefault(fold(name), (name, is_dir)) == (name, is_dir), "ZIP 路径大小写或类型冲突")

    roots = [name for name, is_dir in paths.values() if not is_dir and name.split("/")[-1] == MARKER]
    require(len(roots) == 1 and roots[0].count("/") <= 1, "ZIP 必须只含一个六平面库根")
    prefix = roots[0].removesuffix(MARKER)
    ignored = 0
    for item in members:
        name = item.filename
        selected = name.startswith(prefix) and name != prefix and in_scope(name[len(prefix):].removesuffix("/").split("/"))
        if item.is_dir():
            if selected:
                (stage / name[len(prefix):]).mkdir(parents=True, exist_ok=True, mode=0o700)
            continue
        with archive.open(item) as stream:
            if selected:
                path = stage / name[len(prefix):]
                write_private(path, iter(lambda: stream.read(CHUNK_SIZE), b""))
                try:
                    timestamp = datetime(*item.date_time).timestamp()
                except (ValueError, OSError, OverflowError):
                    raise MergeError("ZIP 内含无效文件时间") from None
                os.utime(path, (timestamp, timestamp))
            else:
                sha256_stream(stream)  # Consume even excluded members so zipfile verifies CRCs.
                ignored += 1
    return ignored


def read_record_files(root, manifest):
    marker = root / MARKER
    require(
        manifest.get(MARKER, ("missing",))[0] == "file" and marker.read_bytes().rstrip() == MARKER.encode(),
        "库不符合六平面布局",
    )
    for plane in PLANES:
        require(manifest.get(f"planes/{plane}/records") == ("directory",), "库缺少六平面记录目录")
    records = {}
    attachments = {}
    for name, entry in manifest.items():
        parts = name.split("/")
        if len(parts) < 4 or parts[0] != "planes" or parts[1] not in RECORD_PLANES or parts[2] != "records":
            continue
        _, plane, _, top, *rest = parts
        if not rest and entry[0] == "file":
            stem, extension = os.path.splitext(top)
            require(extension in (".md", ".json") and IDENTIFIER.fullmatch(stem), "记录文件名或类型无效")
            if extension == ".json":
                row = json.loads((root / name).read_bytes())
                require(
                    isinstance(row, dict) and row.get("id") == stem and row.get("plane") in PLANES
                    and row.get("status") in ("active", "deleted")
                    and (row["status"] == "deleted" if plane == "tombstones" else row["plane"] == plane),
                    "JSON 记录的 ID、状态或平面与所在目录不符",
                )
            key = (plane, fold(stem))
            require(key not in records, "同一平面有重复记录文件")
            records[key] = name
        else:
            suffix = next((item for item in ATTACHMENT_SUFFIXES if top.endswith(item)), None)
            require(
                suffix is not None and (rest or entry[0] == "directory"),
                "记录目录包含无法识别的附件路径",
            )
            key = (plane, fold(top[:-len(suffix)]))
            attachments.setdefault(key, {})[name] = entry[:3]
    require(attachments.keys() <= records.keys(), "发现缺少记录主文件的附件")
    for key, paths in attachments.items():
        stem = Path(records[key]).stem
        require(
            all(any(name.split("/")[3] == stem + suffix for suffix in ATTACHMENT_SUFFIXES) for name in paths),
            "附件目录与记录文件名的大小写不匹配",
        )
    return records, attachments


def relocate_tombstone_attachments(source, manifest, binary):
    """Normalize stranded, manifest-attested attachments in the extracted copy."""
    moved = {}
    relocated_records = set()
    for name, entry in manifest.items():
        parts = name.split("/")
        if len(parts) != 4 or parts[0] != "planes" or parts[1] not in PLANES or parts[2] != "records" or entry[0] != "directory":
            continue
        suffix = next((suffix for suffix in ATTACHMENT_SUFFIXES if parts[3].endswith(suffix)), None)
        if suffix is None:
            continue
        record_base = name[:-len(suffix)]
        if any(record_base + ext in manifest for ext in (".md", ".json")):
            continue
        stem = parts[3][:-len(suffix)]
        record = f"planes/tombstones/records/{stem}.json"
        target = f"planes/tombstones/records/{parts[3]}"
        require(IDENTIFIER.fullmatch(stem) and record in manifest and target not in manifest, "找不到孤立附件的唯一墓碑记录")
        row = json.loads((source / record).read_bytes())
        require(
            isinstance(row, dict) and row.get("id") == stem and row.get("status") == "deleted" and row.get("plane") == parts[1],
            "旧附件与墓碑记录的原平面或 ID 不符",
        )
        expected = row.get("attachment_manifest") or row.get("legacy_attach")
        require(isinstance(expected, str) and expected.strip(), "墓碑记录缺少可核验的旧附件清单")
        (source / name).rename(source / target)
        moved[name] = target
        relocated_records.add(record)
    if not moved:
        return manifest, 0
    updated = tree_manifest(source)
    moved_files = 0
    for name, entry in manifest.items():
        matches = [new + name[len(old):] for old, new in moved.items() if name == old or name.startswith(old + "/")]
        if matches:
            require(len(matches) == 1 and updated.get(matches[0]) == entry and name not in updated, "旧附件归位后字节核验失败")
            moved_files += entry[0] == "file"
        else:
            require(updated.get(name) == entry, "旧附件归位时其他文件发生变化")
    require(len(updated) == len(manifest), "旧附件归位后文件数量不符")
    for record in sorted(relocated_records):
        result = subprocess.run([str(binary), "attach", "sync", record, "--dry-run", "--root", str(source)],
                                capture_output=True, timeout=60, check=False)
        require(result.returncode == 0, "旧附件与墓碑记录内附的清单不符")
    return updated, moved_files


def add_source(source, merged, source_manifest, current_manifest):
    names = {fold(name): name for name in current_manifest}
    files_to_copy = {}
    for name, entry in source_manifest.items():
        if name == ALIASES:
            continue
        existing = names.get(fold(name))
        if existing is None:
            files_to_copy[name] = entry
        else:
            require(
                existing == name and entry[:3] == current_manifest[existing][:3],
                "同路径文件内容不同，合并已停止",
            )
    copy_files(source, merged, files_to_copy)
    return sum(entry[0] == "file" for entry in files_to_copy.values())


def read_aliases(root, paths):
    alias_file = root / ALIASES
    if not alias_file.exists():
        return {}
    entries = {}
    for line in alias_file.read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        require(isinstance(row, dict), "无效的旧版记录别名")
        alias, target = row.get("alias"), row.get("target_rel")
        require(isinstance(alias, str) and 0 < len(alias.encode("utf-8")) <= 4096, "无效的旧版记录别名")
        if not IDENTIFIER.fullmatch(alias):
            parts = checked_parts(alias)
            require(
                alias == "/".join(parts) and len(parts) > 1 and parts[-1].endswith((".md", ".json")),
                "无效的旧版记录路径别名",
            )
        require(isinstance(target, str) and target in paths, "旧版记录别名指向缺失记录")
        key = fold(alias)
        require(key not in entries or entries[key] == row, "旧版记录别名映射冲突")
        entries[key] = row
    return entries


def merge_aliases(source, merged, source_paths, current_paths, source_ids, current_ids):
    incoming = read_aliases(source, source_paths)
    current = read_aliases(merged, current_paths)
    require(all(alias not in current or current[alias] == row for alias, row in incoming.items()), "旧版记录别名冲突")
    for aliases, own, other in ((current, current_ids, source_ids), (incoming, source_ids, current_ids)):
        require(not (aliases.keys() & (other.keys() - own.keys())), "旧版记录别名被另一侧正式 ID 覆盖")
    if not incoming:
        return
    destination = merged / ALIASES
    incoming_file = source / ALIASES
    timestamp = incoming_file.stat().st_mtime_ns
    if not current:
        if destination.exists():
            destination.unlink()
        with incoming_file.open("rb") as stream:
            write_private(destination, iter(lambda: stream.read(CHUNK_SIZE), b""))
        os.utime(destination, ns=(timestamp, timestamp))
    elif incoming.keys() - current.keys():
        timestamp = max(timestamp, destination.stat().st_mtime_ns)
        destination.unlink()
        combined = current | incoming
        write_private(destination, (json_bytes(combined[key]) + b"\n" for key in sorted(combined)))
        os.utime(destination, ns=(timestamp, timestamp))


def load_backend(data_dir, work):
    """Use the already installed, checksum-pinned executable for this host."""
    vendor = data_dir / "program" / "plugins" / "codex-aurorix-agentbook" / "vendor"
    cache = data_dir / "runtime-cache" / "cache" / "dsh-aurorix-agentbook" / "bin"
    if sys.platform == "win32":
        architecture = os.environ.get("PROCESSOR_ARCHITEW6432", os.environ.get("PROCESSOR_ARCHITECTURE", "")).lower()
        target = {"amd64": "x86_64", "arm64": "aarch64"}.get(architecture)
        asset = f"abook-{target}-pc-windows-msvc.exe"
        checksum_file = vendor / (asset + ".sha256")
        name = "abook.exe"
    else:
        architecture = os.uname().machine
        target = {"arm64": "aarch64", "aarch64": "aarch64", "x86_64": "x86_64"}.get(architecture)
        if sys.platform == "darwin":
            tag = "apple-darwin"
        elif sys.platform == "android" or sys.platform.startswith("linux") and Path("/system/build.prop").is_file():
            tag = "linux-android"
        else:
            require(sys.platform.startswith("linux"), "此平台没有固定版本的 abook")
            tag = "unknown-linux-musl"
        asset = f"abook-{target}-{tag}"
        checksum_file = vendor / "SHA256SUMS"
        name = "abook"
    require(target is not None, "此架构没有固定版本的 abook")
    checksums = [line.split() for line in checksum_file.read_text(encoding="ascii").splitlines()]
    entries = [row[0] for row in checksums if len(row) == 2 and row[1].lstrip("*") == asset and RECEIPT.fullmatch(row[0])]
    require(len(entries) == 1, "安装包缺少 abook 校验值")
    cached = cache / asset / name
    require(cached.is_file() and not cached.is_symlink() and file_hash(cached) == entries[0], "安装的 abook 校验失败")
    executable = work / name
    with cached.open("rb") as stream:
        write_private(executable, iter(lambda: stream.read(CHUNK_SIZE), b""))
    require(file_hash(executable) == entries[0], "abook 校验时发生变化")
    executable.chmod(0o700)
    return executable


def read_backend(executable, root, *args):
    try:
        output = subprocess.run(
            [str(executable), *args, "--root", str(root), "--json"],
            capture_output=True, timeout=60, check=False,
        )
        require(output.returncode == 0, f"后端校验失败（{' '.join(args[:2])}，退出码 {output.returncode}）")
        result = json.loads(output.stdout)
        if "output" in result:
            result = json.loads("\n".join(result["output"]))
        require(isinstance(result, dict), "后端校验响应格式错误")
        return result
    except (subprocess.TimeoutExpired, ValueError, TypeError) as error:
        raise MergeError("后端校验超时或响应无效") from error


def verify_inventory(executable, root, expected_records):
    inventory = {}
    offset = 0
    while True:
        page = read_backend(executable, root, "memory", "list", "--include-deleted", "--limit", "250", "--offset", str(offset))
        items = page.get("items")
        require(
            page.get("total") == expected_records and page.get("offset") == offset
            and isinstance(items, list) and len(items) <= min(250, expected_records - offset)
            and (items or offset == expected_records),
            "后端记录数量与文件清单不符",
        )
        for row in items:
            ident, plane, status, revision = (row.get(k) for k in ("id", "plane", "status", "revision"))
            require(
                isinstance(ident, str) and IDENTIFIER.fullmatch(ident)
                and plane in RECORD_PLANES and status in ("active", "deleted")
                and (status == "deleted" or plane in PLANES)
                and re.fullmatch(r"[1-9][0-9]*", str(revision))
                and fold(ident) not in inventory,
                "后端发现无效记录或重复 ID",
            )
            inventory[fold(ident)] = (ident, plane, status, str(revision))
        offset += len(items)
        if offset == expected_records:
            return inventory


def verify_vault(executable, root, manifest):
    require(manifest.get("vault") in (None, ("directory",)), "保险箱必须是目录")
    sealed = [entry for path, entry in manifest.items() if path.startswith("vault/")]
    require(
        all(entry[0] == "file" and SEALED_NAME.fullmatch(path.removeprefix("vault/"))
            for path, entry in manifest.items() if path.startswith("vault/")),
        "保险箱含无法确认的格式，整库合并已停止",
    )
    if not sealed:
        return 0
    result = read_backend(executable, root, "vault", "verify", "--dry-run")
    entries = result.get("entries")
    require(
        result.get("ok") is True and result.get("bad") == 0 and result.get("unverified") == 0
        and result.get("total") == len(sealed) and isinstance(entries, list) and len(entries) == len(sealed)
        and all(isinstance(entry, dict) and entry.get("ok") is True and entry.get("verified") is True for entry in entries),
        "保险箱的密封条目无法全部验证，整库合并已停止",
    )
    return len(sealed)


def plan_merge(archive, data, work):
    source = work / "source"
    merged = work / "merged"
    before = tree_manifest(data / "book")
    create_private_tree(data / "book", merged)
    require(tree_manifest(merged) == before, "读取时当前库发生变化")
    source.mkdir(mode=0o700)
    with archive.open("rb") as stream:
        archive_hash = sha256_stream(stream)
        stream.seek(0)
        with ZipFile(stream) as zip_file:
            ignored = unpack_zip(zip_file, source)
        stream.seek(0)
        require(sha256_stream(stream) == archive_hash, "读取时源 ZIP 发生变化")
    source_files = tree_manifest(source)
    binary = load_backend(data, work)
    source_files, relocated_attachments = relocate_tombstone_attachments(source, source_files, binary)
    current, current_attachments = read_record_files(merged, before)
    incoming, incoming_attachments = read_record_files(source, source_files)
    for key in current.keys() & incoming.keys():
        require(
            current[key] == incoming[key]
            and before[current[key]][:3] == source_files[incoming[key]][:3]
            and current_attachments.get(key, {}) == incoming_attachments.get(key, {}),
            "发现已存在记录或附件与备份有冲突，合并已停止",
        )
    current_ids = verify_inventory(binary, merged, len(current))
    source_ids = verify_inventory(binary, source, len(incoming))
    verify_vault(binary, merged, before)
    verify_vault(binary, source, source_files)
    added_files = add_source(source, merged, source_files, before)
    merge_aliases(source, merged, set(incoming.values()), set(current.values()), source_ids, current_ids)
    after = tree_manifest(merged)
    combined = verify_inventory(binary, merged, len(current.keys() | incoming.keys()))
    require(
        all(key in combined and combined[key] == row for group in (current_ids, source_ids) for key, row in group.items()),
        "合并结果未完整保留两边的记录",
    )
    vault_count = verify_vault(binary, merged, after)
    require(
        all(after.get(name) == entry for name, entry in before.items() if name != ALIASES),
        "无法逐字节保留当前库文件",
    )
    require(
        all(after.get(name, ())[:3] == entry[:3] for name, entry in source_files.items() if name != ALIASES),
        "导入后的记录或附件字节不完整",
    )
    identity = {
        "schema": 1,
        "dataDir": str(data),
        "archiveHash": archive_hash,
        "before": digest_manifest(before),
        "after": digest_manifest(after),
    }
    receipt = sha256(json_bytes(identity)).hexdigest()
    report = {
        **identity,
        "receipt": receipt,
        "currentRecords": len(current),
        "backupRecords": len(incoming),
        "addedRecords": len(combined) - len(current_ids),
        "totalActiveRecords": sum(row[2] == "active" for row in combined.values()),
        "totalDeletedRecords": sum(row[2] == "deleted" for row in combined.values()),
        "addedFiles": added_files,
        "relocatedAttachmentFiles": relocated_attachments,
        "verifiedSealedVaultFiles": vault_count,
        "sourceAuxiliaryFilesLeftInZip": ignored,
    }
    return report


@contextmanager
def offline_lock(data):
    lock = data / LOCK_NAME
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    require(not lock.is_symlink(), "维护锁必须是普通文件")
    with os.fdopen(os.open(lock, flags, 0o600), "r+b", buffering=0) as stream:
        mode = os.fstat(stream.fileno())
        require(stat.S_ISREG(mode.st_mode) and mode.st_nlink == 1, "维护锁必须是普通文件")
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise MergeError("已有另一个合并进程") from None
        yield


@contextmanager
def backend_write_lock(data):
    if os.name == "nt":
        yield  # Offline use is required on every platform.
        return
    # Pinned abook's native sibling lock covers supported backend writers on Unix.
    digest = sha256(os.fsencode(data / "book")).hexdigest()[:16]
    lock = data / f".abook-{digest}.lock"
    holder = f"{os.getpid()} {int(time.time())}\n".encode()
    try:
        write_private(lock, (holder,))
    except FileExistsError:
        require(not lock.is_symlink() and lock.is_file(), "后端写入锁不是普通文件")
        token = lock.read_bytes()
        match = re.fullmatch(rb"([1-9][0-9]{0,9}) [1-9][0-9]{0,19}\s*", token)
        require(match is not None, "后端写入锁无法识别")
        try:
            os.kill(int(match[1]), 0)
        except ProcessLookupError:
            require(lock.read_bytes() == token, "后端写入锁已变化")
            lock.unlink()
            write_private(lock, (holder,))
        else:
            raise MergeError("后端写入仍在进行，请先关闭 Codex 和网页面板")
    try:
        yield
    finally:
        if lock.is_file() and not lock.is_symlink() and lock.read_bytes() == holder:
            lock.unlink()


def sync_tree(root):
    if os.name == "nt":
        return
    for directory, _, files in os.walk(root, topdown=False):
        path = Path(directory)
        for name in files:
            with (path / name).open("rb") as stream:
                os.fsync(stream.fileno())
        sync_dir(path)


def activate(data, work, plan):
    current = data / "book"
    transaction = data / (TRANSACTION_PREFIX + plan["receipt"])
    require(digest_manifest(tree_manifest(current)) == plan["before"], "执行前当前库发生变化，请重新预演")
    if transaction.exists() or transaction.is_symlink():
        # A confirmed recovered/rolled-back transaction must retain its merged
        # snapshot even if the owner applies the same immutable receipt again.
        recover(data, plan["receipt"], require_original_live=True)
        history = Path(tempfile.mkdtemp(prefix=".aurorix-merge-history-", dir=data))
        transaction.rename(history / "transaction")
        sync_dir(history)
        sync_dir(data)
    sync_tree(work / "merged")
    prepared = work / "transaction"
    prepared.mkdir(mode=0o700)
    write_private(prepared / "plan.json", (json_bytes(plan) + b"\n",))
    (work / "merged").rename(prepared / "staged")
    sync_dir(prepared)
    sync_dir(work)
    prepared.rename(transaction)
    sync_dir(work)
    sync_dir(data)
    have_old = False
    have_new = False
    old = transaction / "original"
    staged = transaction / "staged"
    try:
        require(digest_manifest(tree_manifest(current)) == plan["before"], "执行前当前库发生变化，请重新预演")
        current.rename(old)
        have_old = True
        sync_dir(data)
        sync_dir(transaction)
        staged.rename(current)
        have_new = True
        sync_dir(data)
        sync_dir(transaction)
        require(digest_manifest(tree_manifest(current)) == plan["after"], "切换后库校验失败")
    except BaseException:
        if have_old:
            if have_new and not staged.exists():
                current.rename(staged)
            require(not current.exists(), "当前库发生并发写入，请手动恢复事务")
            old.rename(current)
            sync_dir(data)
            sync_dir(transaction)
        raise
    return transaction


def read_transaction(data, receipt):
    txn = data / (TRANSACTION_PREFIX + receipt)
    require(txn.is_dir() and not txn.is_symlink(), "找不到此回滚事务")
    manifest_path = txn / "plan.json"
    require(manifest_path.is_file() and not manifest_path.is_symlink(), "事务缺少预演回执")
    plan = json.loads(manifest_path.read_text(encoding="utf-8"))
    identity = {name: plan[name] for name in ("schema", "dataDir", "archiveHash", "before", "after")}
    require(
        plan["schema"] == 1 and str(data) == plan["dataDir"]
        and all(isinstance(plan[name], str) and RECEIPT.fullmatch(plan[name]) for name in ("archiveHash", "before", "after"))
        and sha256(json_bytes(identity)).hexdigest() == receipt,
        "回滚回执无效",
    )
    return txn, plan


def rollback(data, receipt):
    txn, plan = read_transaction(data, receipt)
    old, current, saved_merged = txn / "original", data / "book", txn / "rolled-back"
    require(not saved_merged.exists() and not saved_merged.is_symlink(), "回滚已执行或有待恢复事务")
    require(digest_manifest(tree_manifest(old)) == plan["before"], "原库不再匹配回执")
    require(current.exists(), "当前库目录缺失，请先运行 --recover")
    require(digest_manifest(tree_manifest(current)) == plan["after"], "合并后有新写入，回滚会丢失这些改动")
    try:
        current.rename(saved_merged)
        sync_dir(data)
        sync_dir(txn)
        old.rename(current)
    except BaseException:
        if saved_merged.exists() and not current.exists():
            saved_merged.rename(current)
            sync_dir(data)
            sync_dir(txn)
        raise
    sync_dir(data)
    sync_dir(txn)
    require(digest_manifest(tree_manifest(current)) == plan["before"], "回滚后校验失败")
    return {"status": "rolled-back", "receipt": receipt}


def recover(data, receipt, *, require_original_live=False):
    txn, plan = read_transaction(data, receipt)
    current, original = data / "book", txn / "original"
    candidates = [txn / slot for slot in ("staged", "rolled-back") if (txn / slot).exists() or (txn / slot).is_symlink()]
    require(len(candidates) == 1, "事务缺少唯一可验证的合并副本")
    require(digest_manifest(tree_manifest(candidates[0])) == plan["after"], "合并副本不再匹配回执")
    if current.exists() or current.is_symlink():
        require(
            not original.exists() and not original.is_symlink()
            and digest_manifest(tree_manifest(current)) == plan["before"],
            "当前库已经存在且无法确认为原库，恢复已停止",
        )
    else:
        require(not require_original_live, "事务需要先执行 --recover 恢复原库")
        require(digest_manifest(tree_manifest(original)) == plan["before"], "原库不再匹配回执")
        original.rename(current)
        sync_dir(data)
        sync_dir(txn)
        require(digest_manifest(tree_manifest(current)) == plan["before"], "恢复后库校验失败")
    return {"status": "recovered", "receipt": receipt}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, epilog="执行、回滚或恢复前，必须关闭所有使用目标库的 Codex、面板和后端进程。")
    parser.add_argument("--backup", type=Path, help="已有六平面布局的 AgentsBook ZIP")
    parser.add_argument("--data-dir", type=Path, required=True, help="Aurorix 数据目录，包含 book、program 和 runtime-cache")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--apply", metavar="RECEIPT", help="执行已预演的合并")
    action.add_argument("--rollback", metavar="RECEIPT", help="用同一次合并的回执恢复原库")
    action.add_argument("--recover", metavar="RECEIPT", help="异常退出后核对事务并恢复原库")
    parser.add_argument("--confirm-offline", action="store_true", help="确认所有访问目标库的进程都已关闭")
    args = parser.parse_args(argv)
    receipt = args.apply or args.rollback or args.recover
    if receipt and not (RECEIPT.fullmatch(receipt) and args.confirm_offline):
        parser.error("执行、回滚或恢复需要有效回执和 --confirm-offline")
    if bool(args.backup) == bool(args.rollback or args.recover):
        parser.error("预演和执行需要 --backup，回滚和恢复不需要")
    try:
        data = args.data_dir.resolve(strict=True)
        if args.rollback or args.recover:
            with offline_lock(data), backend_write_lock(data):
                report = rollback(data, receipt) if args.rollback else recover(data, receipt)
        else:
            archive = args.backup.resolve(strict=True)
            require(archive.is_file() and not archive.is_relative_to(data), "请使用数据目录之外的普通 ZIP 文件")
            with tempfile.TemporaryDirectory(prefix=".aurorix-preview-", dir=data) as tmp_dir:
                work = Path(tmp_dir)
                if args.apply:
                    with offline_lock(data):
                        report = plan_merge(archive, data, work)
                        require(hmac.compare_digest(args.apply, report["receipt"]), "输入或库已变化，请重新预演")
                        with backend_write_lock(data):
                            report["rollbackDir"] = str(activate(data, work, report))
                        report["status"] = "applied"
                else:
                    report = plan_merge(archive, data, work)
                    report["status"] = "preview"
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0
    except (MergeError, OSError, BadZipFile, ValueError, TypeError, KeyError, subprocess.TimeoutExpired) as error:
        message = str(error) if isinstance(error, MergeError) else type(error).__name__
        print(json.dumps({"status": "failed", "error": message}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
