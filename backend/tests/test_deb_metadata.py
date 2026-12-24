"""Tests for Debian package metadata parsing."""

import sys
from pathlib import Path

# Keep imports stable whether pytest is launched from the repository root
# or from the backend/ directory in a CI runner.
BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.main import parse_deb_metadata


def test_parse_deb_metadata_reads_expected_fields():
    output = """Package: sample-app
Version: 1.2.3
Architecture: amd64
Maintainer: Example Maintainer <maintainer@example.test>
Installed-Size: 2048
Depends: libc6 (>= 2.34), libx11-6
Description: A sample application
 with a continued description line
Section: misc
"""
    result = parse_deb_metadata(output)
    assert result["Package"] == "sample-app"
    assert result["Version"] == "1.2.3"
    assert result["Architecture"] == "amd64"
    assert result["Description"] == "A sample application\nwith a continued description line"
    assert "Section" not in result


def test_parse_deb_metadata_does_not_invent_missing_fields():
    assert parse_deb_metadata("Package: sample-app\nVersion: 1.0\n") == {
        "Package": "sample-app",
        "Version": "1.0",
    }
