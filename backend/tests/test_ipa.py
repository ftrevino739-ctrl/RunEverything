from __future__ import annotations

import plistlib
import stat
import zipfile

import pytest
from fastapi import HTTPException

from app.main import inspect_ipa


def write_ipa(path, *, info=None, include_executable=True, extra_entries=()):
    app_info = info or {
        "CFBundleIdentifier": "com.example.sample",
        "CFBundleExecutable": "Sample",
        "CFBundleName": "Sample",
        "CFBundleShortVersionString": "1.2.3",
        "CFBundleVersion": "42",
        "MinimumOSVersion": "15.0",
    }
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("Payload/Sample.app/Info.plist", plistlib.dumps(app_info))
        if include_executable:
            archive.writestr("Payload/Sample.app/Sample", b"not-executed-test-binary")
        for name, data in extra_entries:
            archive.writestr(name, data)


def test_inspect_ipa_returns_bundle_metadata_without_executing_app(tmp_path):
    path = tmp_path / "sample.ipa"
    write_ipa(path)

    metadata = inspect_ipa(path)

    assert metadata["Bundle Identifier"] == "com.example.sample"
    assert metadata["App Name"] == "Sample"
    assert metadata["Version"] == "1.2.3"
    assert metadata["Build"] == "42"
    assert metadata["Minimum iOS"] == "15.0"
    assert metadata["Archive"] == "Valid IPA structure"
    assert metadata["Execution"].startswith("Validation only")


def test_inspect_ipa_rejects_non_zip_file(tmp_path):
    path = tmp_path / "broken.ipa"
    path.write_bytes(b"not a zip archive")

    with pytest.raises(HTTPException) as error:
        inspect_ipa(path)

    assert error.value.status_code == 422


def test_inspect_ipa_requires_app_info_plist(tmp_path):
    path = tmp_path / "missing-info.ipa"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("Payload/Sample.app/Sample", b"binary")

    with pytest.raises(HTTPException, match="Info.plist"):
        inspect_ipa(path)


def test_inspect_ipa_requires_executable_inside_app_bundle(tmp_path):
    path = tmp_path / "missing-executable.ipa"
    write_ipa(path, include_executable=False)

    with pytest.raises(HTTPException, match="executable"):
        inspect_ipa(path)


def test_inspect_ipa_rejects_path_traversal(tmp_path):
    path = tmp_path / "traversal.ipa"
    write_ipa(path, extra_entries=[("Payload/../outside.txt", b"")])

    with pytest.raises(HTTPException, match="unsafe archive path"):
        inspect_ipa(path)


def test_inspect_ipa_rejects_symbolic_links(tmp_path):
    path = tmp_path / "symlink.ipa"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("Payload/Sample.app/Info.plist", plistlib.dumps({
            "CFBundleIdentifier": "com.example.sample",
            "CFBundleExecutable": "Sample",
        }))
        link = zipfile.ZipInfo("Payload/Sample.app/Sample")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(link, "outside")

    with pytest.raises(HTTPException, match="symbolic link"):
        inspect_ipa(path)


def test_inspect_ipa_rejects_invalid_bundle_identifier(tmp_path):
    path = tmp_path / "bad-bundle.ipa"
    write_ipa(path, info={
        "CFBundleIdentifier": "../bad",
        "CFBundleExecutable": "Sample",
    })

    with pytest.raises(HTTPException, match="bundle identifier"):
        inspect_ipa(path)
