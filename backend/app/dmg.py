from __future__ import annotations

import plistlib
import re
import struct
from pathlib import Path
from typing import Any

from fastapi import HTTPException

KOLY_MAGIC = b"koly"
KOLY_SIZE = 512
MAX_XML_BYTES = 32 * 1024 * 1024
MAX_BLOCK_MAPS = 256


def inspect_dmg(path: Path) -> dict[str, str]:
    """Inspect a UDIF trailer and its plist without mounting or executing the image."""
    try:
        file_size = path.stat().st_size
        if file_size < KOLY_SIZE:
            raise HTTPException(status_code=422, detail="DMG is too small to contain a UDIF trailer")

        with path.open("rb") as image:
            image.seek(file_size - KOLY_SIZE)
            trailer = image.read(KOLY_SIZE)
            if len(trailer) != KOLY_SIZE or trailer[:4] != KOLY_MAGIC:
                raise HTTPException(
                    status_code=415,
                    detail="Unsupported DMG container: only Apple UDIF images with a koly trailer are accepted",
                )

            version, header_size, flags = struct.unpack_from(">III", trailer, 4)
            data_offset, data_length = struct.unpack_from(">QQ", trailer, 24)
            resource_offset, resource_length = struct.unpack_from(">QQ", trailer, 40)
            segment_number, segment_count = struct.unpack_from(">II", trailer, 56)
            xml_offset, xml_length = struct.unpack_from(">QQ", trailer, 216)
            image_variant = struct.unpack_from(">I", trailer, 488)[0]
            sector_count = struct.unpack_from(">Q", trailer, 492)[0]

            if version != 4 or header_size != KOLY_SIZE:
                raise HTTPException(status_code=422, detail="Unsupported or malformed UDIF trailer version")
            if segment_count not in (0, 1) or segment_number not in (0, 1):
                raise HTTPException(status_code=415, detail="Multi-segment DMG images are not supported yet")
            if data_length == 0 or data_offset > file_size or data_length > file_size - data_offset:
                raise HTTPException(status_code=422, detail="DMG data-fork bounds are invalid")
            if resource_length and (
                resource_offset > file_size or resource_length > file_size - resource_offset
            ):
                raise HTTPException(status_code=422, detail="DMG resource-fork bounds are invalid")
            if xml_length == 0:
                raise HTTPException(
                    status_code=415,
                    detail="This UDIF image has no XML block map; legacy resource-fork-only images are not supported",
                )
            if xml_length > MAX_XML_BYTES or xml_offset > file_size or xml_length > file_size - xml_offset:
                raise HTTPException(status_code=422, detail="DMG XML metadata range is invalid or too large")

            image.seek(xml_offset)
            xml_data = image.read(xml_length)
            if len(xml_data) != xml_length:
                raise HTTPException(status_code=422, detail="DMG XML metadata is truncated")

        try:
            plist = plistlib.loads(xml_data)
        except (plistlib.InvalidFileException, ValueError, TypeError, OverflowError) as exc:
            raise HTTPException(status_code=422, detail="DMG contains an invalid property-list block map") from exc

        if not isinstance(plist, dict):
            raise HTTPException(status_code=422, detail="DMG property-list metadata must be a dictionary")

        resource_fork = plist.get("resource-fork", plist.get("resourceFork", {}))
        if not isinstance(resource_fork, dict):
            raise HTTPException(status_code=422, detail="DMG resource-fork metadata is malformed")
        block_maps = resource_fork.get("blkx", [])
        if not isinstance(block_maps, list) or len(block_maps) > MAX_BLOCK_MAPS:
            raise HTTPException(status_code=422, detail="DMG block-map table is invalid")
        if not block_maps:
            raise HTTPException(status_code=422, detail="DMG does not contain a usable UDIF block map")

        partition_names: list[str] = []
        for item in block_maps:
            if not isinstance(item, dict):
                raise HTTPException(status_code=422, detail="DMG contains a malformed partition entry")
            name = item.get("Name") or item.get("name") or item.get("CFName") or "Partition"
            if isinstance(name, str):
                partition_names.append(name[:120])
            else:
                partition_names.append("Partition")

        variant = {
            1: "device-image",
            2: "partition-image",
        }.get(image_variant, f"unknown-{image_variant}")

        return {
            "Container": "Apple UDIF disk image",
            "UDIF Version": str(version),
            "Image Variant": variant,
            "Logical Size": f"{sector_count * 512} bytes",
            "Partitions": str(len(block_maps)),
            "Partition Names": ", ".join(partition_names[:8]),
            "Block Map": "Present",
            "Archive": "Valid UDIF trailer and property list",
            "Runtime": "Local Darling host agent (Fedora/Linux)",
            "Execution": "Read-only mount; app launch requires explicit confirmation and runs with host-user privileges",
        }
    except HTTPException:
        raise
    except OSError as exc:
        raise HTTPException(status_code=422, detail="Could not read the uploaded DMG image") from exc
