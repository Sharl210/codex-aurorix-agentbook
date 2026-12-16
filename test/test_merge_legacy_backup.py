"""Acceptance tests for legacy ZIP merges against a checksum-pinned native abook."""

import importlib.util
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "tools" / "merge-legacy-backup.py"
VENDOR = REPO / "plugins" / "codex-aurorix-agentbook" / "vendor"
SPEC = importlib.util.spec_from_file_location("merge_legacy_backup", SCRIPT)
MERGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MERGE)


def native_asset():
    arch = platform.machine().lower()
    arch = {"arm64": "aarch64", "amd64": "x86_64"}.get(arch, arch)
    if sys.platform == "win32":
        arch = os.environ.get("PROCESSOR_ARCHITEW6432", arch).lower()
        arch = {"arm64": "aarch64", "amd64": "x86_64"}.get(arch, arch)
        target = f"abook-{arch}-pc-windows-msvc.exe"
        return target, target + ".sha256", "abook.exe"
    if sys.platform == "android" or (sys.platform.startswith("linux") and Path("/system/build.prop").is_file()):
        return f"abook-{arch}-linux-android", "SHA256SUMS", "abook"
    if sys.platform == "darwin":
        return f"abook-{arch}-apple-darwin", "SHA256SUMS", "abook"
    if sys.platform.startswith("linux"):
        return f"abook-{arch}-unknown-linux-musl", "SHA256SUMS", "abook"
    raise unittest.SkipTest(f"No packaged backend for {sys.platform}/{arch}")


class MergeLegacyBackupTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="aurorix-merge-test-"))).resolve()
        self.data = self.base / "data"
        self.book = self.data / "book"
        self.source = self.base / "source"
        self.archive = self.base / "AgentsBook-fixture.zip"
        self.env = os.environ | {key: str(self.base / key.lower()) for key in (
            "ABOOK_ROOT", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
        )}
        target, checksum, executable = native_asset()
        vendor = self.data / "program" / "plugins" / "codex-aurorix-agentbook" / "vendor"
        vendor.mkdir(parents=True)
        shutil.copyfile(VENDOR / checksum, vendor / checksum)
        self.binary = self.data / "runtime-cache" / "cache" / "dsh-aurorix-agentbook" / "bin" / target / executable
        self.binary.parent.mkdir(parents=True)
        shutil.copyfile(VENDOR / target, self.binary)
        self.binary.chmod(0o700)
        self.abook(self.book, "memory", "init")
        self.abook(self.source, "memory", "init")
        self.original = self.write(self.book, "explicit", "Existing synthetic Android record")

    def abook(self, root, *args, json_output=True):
        result = subprocess.run(
            [str(self.binary), *args, "--root", str(root), *(["--json"] if json_output else [])],
            capture_output=True, encoding="utf-8", cwd=self.base, env=self.env, timeout=30,
        )
        self.assertEqual(result.returncode, 0, (args, result.stdout, result.stderr))
        return json.loads(result.stdout) if json_output else result.stdout

    def write(self, root, plane, title):
        return self.abook(root, "memory", "write", "--plane", plane, "--title", title,
                          "--read-when", "synthetic test", "--content", "Synthetic fixture content.")

    def read(self, ident):
        return self.abook(self.book, "memory", "read", "--id", ident)

    def md(self, root, stem, ident, plane="long_term"):
        path = root / "planes" / plane / "records" / (stem + ".md")
        path.write_text(f"ID={ident}\nTITLE={stem}\nSTATUS=active\nREAD_WHEN=synthetic test\n\nFixture text.\n",
                        encoding="utf-8")
        return path

    def legacy_tombstone_with_stranded_attachment(self, *, attachment_plane="episodic", attested=True):
        record = self.write(self.source, "episodic", "Synthetic deleted record with an attachment")
        ident = record["id"]
        payload = self.base / "synthetic-attachment.bin"
        payload.write_bytes(b"synthetic binary attachment\x00\x01")
        original_path = Path("planes", "episodic", "records", ident + ".json")
        self.abook(self.source, "attach", "add", original_path.as_posix(), str(payload), json_output=False)
        attached = self.abook(self.source, "memory", "read", "--id", ident)
        self.abook(self.source, "memory", "delete", "--id", ident, "--expect-revision", str(attached["revision"]))

        tombstone_path = Path("planes", "tombstones", "records", ident + ".json")
        tombstone = self.abook(self.source, "memory", "read", "--id", ident)
        self.assertEqual((tombstone["id"], tombstone["plane"], tombstone["status"]), (ident, "episodic", "deleted"))
        self.assertEqual(tombstone["attachment_manifest"], attached["attachment_manifest"])
        attachment_dir = ident + "-refs"
        normalized = tombstone_path.parent / attachment_dir
        stranded = Path("planes", attachment_plane, "records", attachment_dir)
        (self.source / normalized).rename(self.source / stranded)
        if not attested:
            del tombstone["attachment_manifest"]
            (self.source / tombstone_path).write_text(json.dumps(tombstone), encoding="utf-8")
        return tombstone, tombstone_path, normalized / payload.name, stranded / payload.name, payload.read_bytes()

    def archive_source(self):
        with ZipFile(self.archive, "w", compression=ZIP_DEFLATED) as archive:
            for item in sorted(self.source.rglob("*")):
                archive.write(item, "AgentsBook/" + item.relative_to(self.source).as_posix())

    def run_tool(self, *args, returncode=0, include_backup=True):
        command = [sys.executable, str(SCRIPT), "--data-dir", str(self.data)]
        if include_backup:
            command += ["--backup", str(self.archive)]
        result = subprocess.run(
            command + list(args), capture_output=True, encoding="utf-8", cwd=self.base, env=self.env, timeout=45,
        )
        self.assertEqual(result.returncode, returncode, (result.stdout, result.stderr))
        return json.loads(result.stdout if returncode == 0 else result.stderr)

    def test_preview_apply_and_rollback_preserve_all_record_kinds(self):
        md_file = self.md(self.source, "fixture-legacy-stem", "fixture-legacy-header")
        md_rel = md_file.relative_to(self.source).as_posix()
        aliases = [
            {"alias": "fixture-legacy-alias", "target_rel": md_rel},
            {"alias": "canonical/fixture-library/fixture-original.md", "target_rel": md_rel},
        ]
        (self.source / "legacy_aliases.jsonl").write_text(
            "".join(json.dumps(alias) + "\n" for alias in aliases), encoding="utf-8",
        )
        attached = md_file.with_name(md_file.stem + "-refs") / "nested" / "fixture.bin"
        attached.parent.mkdir(parents=True)
        attached.write_bytes(b"synthetic binary attachment\x00\x01")
        native = self.write(self.source, "profile", "Imported synthetic JSON record")
        deleted = self.write(self.source, "episodic", "Imported synthetic tombstone")
        self.abook(self.source, "memory", "delete", "--id", deleted["id"], "--expect-revision", "1")
        soft_deleted = self.write(self.source, "episodic", "Imported synthetic ordinary-plane deletion")
        self.abook(self.source, "memory", "delete", "--id", soft_deleted["id"], "--expect-revision", "1")
        soft_file = soft_deleted["id"] + ".json"
        (self.source / "planes" / "tombstones" / "records" / soft_file).rename(
            self.source / "planes" / "episodic" / "records" / soft_file,
        )
        self.abook(self.source, "vault", "put", "fixture-entry", "--purpose", "Synthetic example",
                   "--body", "synthetic fixture text with no actual secret")
        (self.source / "auxiliary.txt").write_text("Outside the memory data model.\n", encoding="utf-8")
        self.archive_source()

        before = MERGE.tree_manifest(self.book)
        preview = self.run_tool()
        self.assertEqual(MERGE.tree_manifest(self.book), before)
        self.assertEqual(preview["status"], "preview")
        self.assertEqual(preview["currentRecords"], 1)
        self.assertEqual(preview["backupRecords"], 4)
        self.assertEqual(preview["addedRecords"], 4)
        self.assertEqual(preview["totalActiveRecords"], 3)
        self.assertEqual(preview["totalDeletedRecords"], 2)
        self.assertEqual(preview["sourceAuxiliaryFilesLeftInZip"], 1)
        sealed = sorted((self.source / "vault").iterdir())
        self.assertGreater(len(sealed), 1)  # The backend also seals a roster.
        self.assertEqual(preview["verifiedSealedVaultFiles"], len(sealed))

        receipt = preview["receipt"]
        applied = self.run_tool("--apply", receipt, "--confirm-offline")
        self.assertEqual(applied["status"], "applied")
        self.assertEqual(applied["receipt"], receipt)
        self.assertEqual(self.read(self.original["id"]), self.original)
        self.assertEqual(self.read(native["id"]), native)
        self.assertEqual(self.read(aliases[0]["alias"])["id"], "fixture-legacy-header")
        alias_path = Path("legacy_aliases.jsonl")
        self.assertEqual((self.book / alias_path).read_bytes(), (self.source / alias_path).read_bytes())
        self.assertIn(aliases[1], [json.loads(row) for row in (self.book / alias_path).read_text(encoding="utf-8").splitlines()])
        self.assertEqual(self.read("fixture-legacy-header")["content"], "Fixture text.")
        self.assertEqual((self.book / md_rel).read_bytes(), md_file.read_bytes())
        self.assertEqual((self.book / attached.relative_to(self.source)).read_bytes(), attached.read_bytes())
        listed = self.abook(self.book, "attach", "list", md_rel, "--dry-run")
        self.assertEqual(listed["items"][0]["name"], f"{md_file.stem}-refs/nested/fixture.bin")
        for ident in (deleted["id"], soft_deleted["id"]):
            record = self.read(ident)
            self.assertEqual((record["status"], record["revision"]), ("deleted", 2))
        for path in sealed:
            self.assertEqual((self.book / "vault" / path.name).read_bytes(), path.read_bytes())
        self.assertFalse((self.book / "auxiliary.txt").exists())
        self.assertEqual(MERGE.tree_manifest(Path(applied["rollbackDir"]) / "original"), before)

        rollback = self.run_tool("--rollback", receipt, "--confirm-offline", include_backup=False)
        self.assertEqual(rollback["status"], "rolled-back")
        self.assertEqual(MERGE.tree_manifest(self.book), before)
        self.assertEqual(self.read(self.original["id"]), self.original)

    def test_identical_record_is_deduplicated_without_overwriting(self):
        path = Path("planes", "explicit", "records", self.original["id"] + ".json")
        shutil.copyfile(self.book / path, self.source / path)
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        preview = self.run_tool()
        self.assertEqual((preview["currentRecords"], preview["backupRecords"], preview["addedRecords"]), (1, 1, 0))
        self.run_tool("--apply", preview["receipt"], "--confirm-offline")
        self.assertEqual(MERGE.tree_manifest(self.book), before)

    def test_stranded_tombstone_attachment_is_relocated_and_can_be_rolled_back(self):
        tombstone, record_path, normalized, stranded, payload = self.legacy_tombstone_with_stranded_attachment()
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        preview = self.run_tool()
        self.assertEqual(preview["relocatedAttachmentFiles"], 1)
        self.assertEqual(preview["totalDeletedRecords"], 1)
        self.assertEqual(MERGE.tree_manifest(self.book), before)

        receipt = preview["receipt"]
        applied = self.run_tool("--apply", receipt, "--confirm-offline")
        self.assertEqual(applied["relocatedAttachmentFiles"], 1)
        self.assertEqual(self.read(tombstone["id"]), tombstone)
        self.assertEqual((self.book / record_path).read_bytes(), (self.source / record_path).read_bytes())
        self.assertEqual((self.book / normalized).read_bytes(), payload)
        self.assertEqual((self.source / stranded).read_bytes(), payload)
        self.assertFalse((self.book / stranded.parent).exists())
        listing = self.abook(self.book, "attach", "list", record_path.as_posix(), "--dry-run")
        self.assertEqual((listing["id"], listing["count"]), (tombstone["id"], 1))
        self.assertEqual(
            [(item["name"], item["bytes"]) for item in listing["items"]],
            [(normalized.relative_to(record_path.parent).as_posix(), len(payload))],
        )

        rollback = self.run_tool("--rollback", receipt, "--confirm-offline", include_backup=False)
        self.assertEqual(rollback["status"], "rolled-back")
        self.assertEqual(MERGE.tree_manifest(self.book), before)
        self.assertEqual(self.read(self.original["id"]), self.original)

    def test_unattested_stranded_tombstone_attachment_is_rejected(self):
        self.legacy_tombstone_with_stranded_attachment(attested=False)
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        self.assertEqual(self.run_tool(returncode=1)["status"], "failed")
        self.assertEqual(MERGE.tree_manifest(self.book), before)

    def test_stranded_tombstone_attachment_in_the_wrong_plane_is_rejected(self):
        self.legacy_tombstone_with_stranded_attachment(attachment_plane="rules")
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        self.assertEqual(self.run_tool(returncode=1)["status"], "failed")
        self.assertEqual(MERGE.tree_manifest(self.book), before)

    def test_divergent_same_id_refuses_to_apply(self):
        path = Path("planes", "explicit", "records", self.original["id"] + ".json")
        (self.source / path).write_text(json.dumps(self.original | {"content": "Different fixture text."}), encoding="utf-8")
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        self.assertEqual(self.run_tool(returncode=1)["status"], "failed")
        self.assertEqual(MERGE.tree_manifest(self.book), before)

    def test_same_header_id_at_different_paths_is_rejected(self):
        self.md(self.source, "fixture-incoming-stem", self.original["id"])
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        self.assertEqual(self.run_tool(returncode=1)["status"], "failed")
        self.assertEqual(MERGE.tree_manifest(self.book), before)

    def test_distinct_current_and_source_aliases_merge_deterministically(self):
        current = Path("planes", "explicit", "records", self.original["id"] + ".json")
        incoming = self.md(self.source, "fixture-incoming-stem", "fixture-incoming-id")
        rows = (
            {"alias": "fixture-existing-alias", "target_rel": current.as_posix()},
            {"alias": "fixture-incoming-alias", "target_rel": incoming.relative_to(self.source).as_posix()},
        )
        for root, row in zip((self.book, self.source), rows, strict=True):
            (root / "legacy_aliases.jsonl").write_text(json.dumps(row) + "\n", encoding="utf-8")
        self.archive_source()
        preview = self.run_tool()
        self.assertEqual(self.run_tool()["receipt"], preview["receipt"])
        self.run_tool("--apply", preview["receipt"], "--confirm-offline")
        self.assertEqual(self.read(rows[0]["alias"])["id"], self.original["id"])
        self.assertEqual(self.read(rows[1]["alias"])["id"], "fixture-incoming-id")

    def test_alias_resolution_cannot_be_shadowed_by_the_other_library(self):
        incoming = self.md(self.source, "fixture-incoming-stem", "fixture-incoming-id")
        alias = {
            "alias": self.original["id"],
            "target_rel": incoming.relative_to(self.source).as_posix(),
        }
        (self.source / "legacy_aliases.jsonl").write_text(json.dumps(alias) + "\n", encoding="utf-8")
        self.assertEqual(self.abook(self.source, "memory", "read", "--id", alias["alias"])["id"], "fixture-incoming-id")
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        self.assertEqual(self.run_tool(returncode=1)["status"], "failed")
        self.assertEqual(MERGE.tree_manifest(self.book), before)
        self.assertEqual(self.read(self.original["id"]), self.original)

    def test_json_record_with_inconsistent_logical_plane_is_rejected(self):
        incoming = self.write(self.source, "profile", "Synthetic profile in the wrong directory")
        filename = incoming["id"] + ".json"
        (self.source / "planes" / "profile" / "records" / filename).rename(
            self.source / "planes" / "rules" / "records" / filename,
        )
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        self.assertEqual(self.run_tool(returncode=1)["status"], "failed")
        self.assertEqual(MERGE.tree_manifest(self.book), before)

    def test_second_backend_inventory_page_is_merged(self):
        for n in range(252):
            self.md(self.source, f"fixture-{n:03}", f"fixture-id-{n:03}")
        self.archive_source()
        preview = self.run_tool()
        self.assertEqual((preview["backupRecords"], preview["totalActiveRecords"]), (252, 253))
        self.run_tool("--apply", preview["receipt"], "--confirm-offline")
        self.assertEqual(self.read("fixture-id-251")["title"], "fixture-251")

    def test_stale_preview_and_rollback_preserve_new_writes(self):
        self.md(self.source, "fixture-incoming-stem", "fixture-incoming-id")
        self.archive_source()
        stale = self.run_tool()["receipt"]
        concurrent = self.write(self.book, "rules", "Synthetic write after preview")
        before = MERGE.tree_manifest(self.book)
        self.assertEqual(self.run_tool("--apply", stale, "--confirm-offline", returncode=1)["status"], "failed")
        self.assertEqual(MERGE.tree_manifest(self.book), before)
        fresh = self.run_tool()["receipt"]
        self.run_tool("--apply", fresh, "--confirm-offline")
        new = self.write(self.book, "episodic", "Synthetic write after merge")
        before = MERGE.tree_manifest(self.book)
        failure = self.run_tool("--rollback", fresh, "--confirm-offline", returncode=1, include_backup=False)
        self.assertEqual(failure["status"], "failed")
        self.assertEqual(MERGE.tree_manifest(self.book), before)
        self.assertEqual(self.read(concurrent["id"]), concurrent)
        self.assertEqual(self.read(new["id"]), new)

    def test_reapplies_same_receipt_after_rollback_and_preserves_first_transaction(self):
        imported_id = "fixture-incoming-id"
        self.md(self.source, "fixture-incoming-stem", imported_id)
        self.archive_source()
        original_manifest = MERGE.tree_manifest(self.book)
        receipt = self.run_tool()["receipt"]
        first = self.run_tool("--apply", receipt, "--confirm-offline")
        first_txn = Path(first["rollbackDir"])
        first_plan = (first_txn / "plan.json").read_bytes()
        merged_manifest = MERGE.tree_manifest(self.book)

        self.run_tool("--rollback", receipt, "--confirm-offline", include_backup=False)
        self.assertEqual(MERGE.tree_manifest(self.book), original_manifest)
        self.assertEqual(MERGE.tree_manifest(first_txn / "rolled-back"), merged_manifest)

        second = self.run_tool("--apply", receipt, "--confirm-offline")
        self.assertEqual((second["status"], second["receipt"]), ("applied", receipt))
        second_txn = Path(second["rollbackDir"])
        self.assertEqual(MERGE.tree_manifest(second_txn / "original"), original_manifest)
        self.assertEqual(MERGE.tree_manifest(self.book), merged_manifest)
        self.assertEqual(self.read(self.original["id"]), self.original)
        self.assertEqual(self.read(imported_id)["title"], "fixture-incoming-stem")

        archived_txn, = self.data.glob(".aurorix-merge-history-*/transaction")
        self.assertEqual((archived_txn / "plan.json").read_bytes(), first_plan)
        self.assertEqual(MERGE.tree_manifest(archived_txn / "rolled-back"), merged_manifest)

        second_rollback = self.run_tool("--rollback", receipt, "--confirm-offline", include_backup=False)
        self.assertEqual(second_rollback["status"], "rolled-back")
        self.assertEqual(MERGE.tree_manifest(self.book), original_manifest)
        self.assertEqual(MERGE.tree_manifest(archived_txn / "rolled-back"), merged_manifest)

    def test_archive_replacement_invalidates_receipt(self):
        incoming = self.md(self.source, "fixture-incoming-stem", "fixture-incoming-id")
        self.archive_source()
        stale = self.run_tool()["receipt"]
        with incoming.open("a", encoding="utf-8") as text:
            text.write("More fixture text.\n")
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        failure = self.run_tool("--apply", stale, "--confirm-offline", returncode=1)
        self.assertEqual(failure["status"], "failed")
        self.assertEqual(MERGE.tree_manifest(self.book), before)

    def test_activation_failure_restores_original_library(self):
        self.md(self.source, "fixture-incoming-stem", "fixture-incoming-id")
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        work = self.data / "staging-test"
        work.mkdir()
        plan = MERGE.plan_merge(self.archive, self.data, work)
        real_rename = Path.rename

        def fail_install(path, target):
            if path.name == "staged" and target == self.book:
                raise OSError("Synthetic failure during final activation rename")
            return real_rename(path, target)

        with patch.object(Path, "rename", fail_install):
            with self.assertRaisesRegex(OSError, "Synthetic failure during final activation rename"):
                MERGE.activate(self.data, work, plan)
        self.assertEqual(MERGE.tree_manifest(self.book), before)
        self.assertEqual(self.read(self.original["id"]), self.original)

    def test_recovers_interrupted_apply_and_retains_staged_library(self):
        self.md(self.source, "fixture-incoming-stem", "fixture-incoming-id")
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        work = self.data / "staging-test"
        work.mkdir()
        plan = MERGE.plan_merge(self.archive, self.data, work)
        receipt = plan["receipt"]
        txn = self.data / (MERGE.TRANSACTION_PREFIX + receipt)
        txn.mkdir()
        (txn / "plan.json").write_bytes(MERGE.json_bytes(plan) + b"\n")
        staged = txn / "staged"
        (work / "merged").rename(staged)
        staged_manifest = MERGE.tree_manifest(staged)
        self.book.rename(txn / "original")

        result = self.run_tool("--recover", receipt, "--confirm-offline", include_backup=False)

        self.assertEqual((result["status"], result["receipt"]), ("recovered", receipt))
        self.assertEqual(MERGE.tree_manifest(self.book), before)
        self.assertEqual(MERGE.tree_manifest(staged), staged_manifest)
        self.assertFalse((txn / "original").exists())
        self.assertEqual(self.read(self.original["id"]), self.original)

    def test_recovers_interrupted_rollback_and_retains_merged_library(self):
        self.md(self.source, "fixture-incoming-stem", "fixture-incoming-id")
        self.archive_source()
        before = MERGE.tree_manifest(self.book)
        receipt = self.run_tool()["receipt"]
        applied = self.run_tool("--apply", receipt, "--confirm-offline")
        txn = Path(applied["rollbackDir"])
        saved = txn / "rolled-back"
        merged_manifest = MERGE.tree_manifest(self.book)
        self.book.rename(saved)

        result = self.run_tool("--recover", receipt, "--confirm-offline", include_backup=False)

        self.assertEqual((result["status"], result["receipt"]), ("recovered", receipt))
        self.assertEqual(MERGE.tree_manifest(self.book), before)
        self.assertEqual(MERGE.tree_manifest(saved), merged_manifest)
        self.assertFalse((txn / "original").exists())
        self.assertEqual(self.read(self.original["id"]), self.original)


class ArchiveValidationTests(unittest.TestCase):
    def test_duplicate_metadata_is_rejected_before_opening_members(self):
        member = "AgentsBook/abook.memory.layout.v1"
        archive = Mock(spec=ZipFile)
        archive.infolist.return_value = [ZipInfo(member), ZipInfo(member)]
        with tempfile.TemporaryDirectory(prefix="aurorix-merge-metadata-test-") as path:
            with self.assertRaises(MERGE.MergeError):
                MERGE.unpack_zip(archive, Path(path))
            self.assertEqual(list(Path(path).iterdir()), [])
        archive.open.assert_not_called()


if __name__ == "__main__":
    unittest.main()
