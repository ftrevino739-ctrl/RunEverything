from __future__ import annotations
from concurrent.futures import ThreadPoolExecutor
import hashlib
import struct,sys,zipfile
from pathlib import Path
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
BACKEND=Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path: sys.path.insert(0,str(BACKEND))
from app import main
from app.apk import inspect_apk
NI=0xffffffff

def l8(n): return bytes([n]) if n<128 else bytes([0x80|(n>>8),n&255])
def make_manifest(split=None,permissions=()):
    names=["manifest","package","versionCode","versionName","uses-sdk","minSdkVersion","targetSdkVersion","application","label","com.example.sample","3.2.1","Sample App"]
    if permissions:
        names.extend(["uses-permission","name",*permissions])
    if split:
        names.extend(["split", split])
    ids={v:i for i,v in enumerate(names)}; raw=bytearray(); offsets=[]
    for value in names:
        b=value.encode(); offsets.append(len(raw)); raw.extend(l8(len(value))); raw.extend(l8(len(b))); raw.extend(b+b"\0")
    h=28; start=h+4*len(names); size=start+len(raw)
    pool=struct.pack("<HHI",1,h,size)+struct.pack("<IIIII",len(names),0,0x100,start,0)+b"".join(struct.pack("<I",x) for x in offsets)+bytes(raw)
    def st(name,attrs=()):
        arr=bytearray()
        for key,kind,value in attrs:
            if kind=="s": rawid=ids[value]; typ=3; val=rawid
            else: rawid=NI; typ=0x10; val=int(value)
            arr.extend(struct.pack("<IIIHBBI",NI,ids[key],rawid,8,0,typ,val))
        n=16+20+len(arr)
        return struct.pack("<HHI",0x102,16,n)+struct.pack("<II",1,NI)+struct.pack("<IIHHHHHH",NI,ids[name],20,20,len(attrs),0,0,0)+bytes(arr)
    def en(name): return struct.pack("<HHI",0x103,16,24)+struct.pack("<II",1,NI)+struct.pack("<II",NI,ids[name])
    chunks=bytearray(pool)
    root_attrs=[("package","s","com.example.sample"),("versionCode","i",42),("versionName","s","3.2.1")]
    if split:
        root_attrs.append(("split","s",split))
    chunks.extend(st("manifest",root_attrs))
    chunks.extend(st("uses-sdk",[("minSdkVersion","i",23),("targetSdkVersion","i",35)])); chunks.extend(en("uses-sdk"))
    for permission in permissions:
        chunks.extend(st("uses-permission",[("name","s",permission)])); chunks.extend(en("uses-permission"))
    chunks.extend(st("application",[("label","s","Sample App")])); chunks.extend(en("application")); chunks.extend(en("manifest"))
    return struct.pack("<HHI",3,8,8+len(chunks))+bytes(chunks)

def make_apk(path,manifest=None,extra=()):
    with zipfile.ZipFile(path,"w",compression=zipfile.ZIP_DEFLATED) as z:
        if manifest is not None: z.writestr("AndroidManifest.xml",manifest)
        z.writestr("classes.dex",b"dex\n035\x00sample")
        for name,data in extra: z.writestr(name,data)

def apk_bytes():
    from io import BytesIO
    b=BytesIO()
    with zipfile.ZipFile(b,"w",compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("AndroidManifest.xml",make_manifest()); z.writestr("classes.dex",b"dex\n035\x00test")
    return b.getvalue()

def test_inspect_apk_parses_manifest(tmp_path):
    p=tmp_path/"app.apk"; make_apk(p,make_manifest()); m=inspect_apk(p)
    assert m["Package"]=="com.example.sample" and m["App Name"]=="Sample App"
    assert m["Version"]=="3.2.1" and m["Version Code"]=="42"
    assert m["Minimum Android API"]=="23" and m["Target Android API"]=="35"
    assert m["Package Type"]=="Base APK" and m["DEX Files"]=="1"
    assert m["Runtime"] == "Local Android Emulator host agent"
    assert m["Execution"].startswith("Install and launch through the local AVD")

def test_inspect_apk_rejects_nonzip_and_missing_manifest(tmp_path):
    p=tmp_path/"bad.apk"; p.write_bytes(b"not zip")
    with pytest.raises(HTTPException): inspect_apk(p)
    make_apk(p)
    with pytest.raises(HTTPException,match="AndroidManifest.xml"): inspect_apk(p)

def test_inspect_apk_rejects_malformed_manifest_and_traversal(tmp_path):
    p=tmp_path/"bad.apk"; make_apk(p,b"\x03\x00\x08\x00\x08\x00\x00\x00")
    with pytest.raises(HTTPException,match="invalid Android binary manifest"): inspect_apk(p)
    make_apk(p,make_manifest(),[("assets/../../outside",b"x")])
    with pytest.raises(HTTPException,match="unsafe archive path"): inspect_apk(p)

def test_inspect_apk_rejects_duplicate_entries(tmp_path):
    p=tmp_path/"duplicate.apk"
    with zipfile.ZipFile(p,"w") as z:
        z.writestr("AndroidManifest.xml",make_manifest()); z.writestr("androidmanifest.xml",make_manifest())
    with pytest.raises(HTTPException,match="duplicate archive paths"): inspect_apk(p)


def test_upload_capability_is_atomically_consumed_once_under_concurrency(tmp_path):
    token = "single-use-capability-12345678901234567890"
    path = tmp_path / "test.upload-token"
    path.write_text(hashlib.sha256(token.encode("utf-8")).hexdigest(), encoding="ascii")

    with ThreadPoolExecutor(max_workers=12) as workers:
        results = list(workers.map(
            lambda _index: main.consume_upload_capability(path, token),
            range(48),
        ))

    assert sum(results) == 1
    assert not path.exists()


def test_upload_apk_stores_and_deletes(tmp_path,monkeypatch):
    monkeypatch.setattr(main,"UPLOAD_DIR",tmp_path); monkeypatch.setattr(main,"MAX_UPLOAD_BYTES",1024*1024)
    c=TestClient(main.app)
    r=c.post("/api/files/apk",files={"file":("sample.apk",apk_bytes(),"application/vnd.android.package-archive")})
    assert r.status_code==200
    d=r.json(); assert d["format"]=="apk" and d["execution"]["available"] is False
    assert d["metadata"]["Package"]=="com.example.sample"
    assert d["metadata"]["Runtime"] == "Local Android Emulator host agent"
    assert d["execution"]["mode"] == "local-android-host-agent"
    assert d["execution"]["requires_local_runtime"] is True
    assert main.token_matches(tmp_path/f'{d["id"]}.upload-token',d["upload_token"])
    p=tmp_path/f'{d["id"]}.apk'; assert p.is_file()
    assert c.delete(f'/api/files/{d["id"]}').status_code==200 and not p.exists()


def test_apk_download_consumes_one_time_capability_and_deletes_staged_file(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024 * 1024)
    client = TestClient(main.app)
    payload = apk_bytes()
    upload = client.post(
        "/api/files/apk",
        files={"file": ("sample.apk", payload, "application/vnd.android.package-archive")},
    )
    assert upload.status_code == 200
    data = upload.json()
    staged = tmp_path / f'{data["id"]}.apk'
    assert staged.is_file()

    response = client.get(
        f'/api/files/{data["id"]}/apk',
        headers={"Authorization": f'Bearer {data["upload_token"]}'},
    )
    assert response.status_code == 200
    assert response.content == payload
    assert not staged.exists()
    assert not (tmp_path / f'{data["id"]}.upload-token').exists()

    replay = client.get(
        f'/api/files/{data["id"]}/apk',
        headers={"Authorization": f'Bearer {data["upload_token"]}'},
    )
    assert replay.status_code == 404


def test_apk_download_rejects_invalid_or_expired_capability(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    client = TestClient(main.app)
    payload = apk_bytes()
    upload = client.post(
        "/api/files/apk",
        files={"file": ("sample.apk", payload, "application/vnd.android.package-archive")},
    )
    data = upload.json()
    response = client.get(
        f'/api/files/{data["id"]}/apk',
        headers={"Authorization": "Bearer " + "x" * 40},
    )
    assert response.status_code == 401
    assert (tmp_path / f'{data["id"]}.apk').is_file()


def test_upload_apk_rejects_wrong_extension_and_oversize(tmp_path,monkeypatch):
    monkeypatch.setattr(main,"UPLOAD_DIR",tmp_path); monkeypatch.setattr(main,"MAX_UPLOAD_BYTES",1024)
    c=TestClient(main.app)
    assert c.post("/api/files/apk",files={"file":("foo.zip",apk_bytes())}).status_code==415
    monkeypatch.setattr(main,"MAX_UPLOAD_BYTES",4)
    assert c.post("/api/files/apk",files={"file":("foo.apk",b"too large")}).status_code==413
    assert list(tmp_path.iterdir())==[]


def test_inspect_apk_counts_multidex_entries_with_two_digit_indexes(tmp_path):
    path = tmp_path / "multidex.apk"
    make_apk(
        path,
        make_manifest(),
        [
            ("classes2.dex", b"dex\\n035\\x00second"),
            ("classes10.dex", b"dex\\n035\\x00tenth"),
            ("classes20.dex", b"dex\\n035\\x00twentieth"),
            ("classes1.dex", b"not a valid multidex index"),
        ],
    )
    metadata = inspect_apk(path)
    assert metadata["DEX Files"] == "4"


def test_inspect_apk_marks_split_apk_packages_for_bundle_installation(tmp_path):
    path = tmp_path / "split.apk"
    make_apk(path, make_manifest(split="config.arm64_v8a"))
    metadata = inspect_apk(path)
    assert metadata["Package Type"] == "Split APK"


def test_inspect_apk_reports_native_abis_libraries_and_internet_permission(tmp_path):
    path = tmp_path / "native.apk"
    make_apk(
        path,
        make_manifest(permissions=("android.permission.INTERNET",)),
        [
            ("lib/arm64-v8a/libengine.so", b"\x7fELF"),
            ("lib/arm64-v8a/libsupport.so", b"\x7fELF"),
            ("lib/x86_64/libsupport.so", b"\x7fELF"),
            ("assets/data.bin", b"payload"),
        ],
    )

    metadata = inspect_apk(path)

    assert metadata["Native ABIs"] == "arm64-v8a, x86_64"
    assert metadata["Native Libraries"] == "3"
    assert metadata["Internet Permission"] == "Declared"
    assert metadata["Requested Permissions"] == "1"


def make_elf64(machine=183, alignments=(16384,)):
    data = bytearray(64 + 56 * len(alignments))
    data[:7] = bytes((0x7F, 0x45, 0x4C, 0x46, 2, 1, 1))
    struct.pack_into("<H", data, 16, 3)  # ET_DYN
    struct.pack_into("<H", data, 18, machine)
    struct.pack_into("<Q", data, 32, 64)
    struct.pack_into("<HH", data, 54, 56, len(alignments))
    for index, alignment in enumerate(alignments):
        struct.pack_into(
            "<IIQQQQQQ",
            data,
            64 + index * 56,
            1, 5, index * max(alignment, 1), 0, 0, 0, 0, alignment,
        )
    return bytes(data)


def test_inspect_apk_detects_arm64_native_library_16kb_alignment_issues(tmp_path):
    path = tmp_path / "native-page-alignment.apk"
    make_apk(
        path,
        make_manifest(permissions=("android.permission.INTERNET",)),
        [
            ("lib/arm64-v8a/libengine.so", make_elf64(alignments=(16384, 16384))),
            ("lib/arm64-v8a/libzstd-jni.so", make_elf64(alignments=(4096, 4096))),
        ],
    )

    metadata = inspect_apk(path)

    assert metadata["Native ELF Architectures"] == "ARM64"
    assert metadata["Native ABIs"] == "arm64-v8a"
    assert metadata["Native Libraries"] == "2"
    assert metadata["16 KB ELF Alignment"] == (
        "Not 16 KB compatible: lib/arm64-v8a/libzstd-jni.so "
        "(minimum PT_LOAD p_align=0x1000)"
    )


def test_inspect_apk_confirms_all_native_elf_segments_are_16kb_aligned(tmp_path):
    path = tmp_path / "native-16kb.apk"
    make_apk(
        path,
        make_manifest(),
        [("lib/arm64-v8a/libengine.so", make_elf64(alignments=(16384, 16384, 16384)))],
    )

    metadata = inspect_apk(path)

    assert metadata["Native ELF Architectures"] == "ARM64"
    assert metadata["16 KB ELF Alignment"] == "All PT_LOAD segments are 16 KB aligned"
