from __future__ import annotations
import re, struct, zipfile
from pathlib import Path, PurePosixPath
from typing import Any
from fastapi import HTTPException

NO_INDEX=0xffffffff
STRING_POOL=1
XML_TYPE=3
START_ELEMENT=0x0102
END_ELEMENT=0x0103
TYPE_STRING=3
TYPE_INT_DEC=0x10
TYPE_INT_HEX=0x11
TYPE_INT_BOOLEAN=0x12
PACKAGE_RE=re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$")

class ManifestError(ValueError): pass

def need(data: bytes, pos: int, size: int, end: int) -> None:
    if pos<0 or size<0 or pos>end or size>end-pos: raise ManifestError("Out-of-range Android manifest field")

def read_chunk(data: bytes, pos: int, end: int):
    need(data,pos,8,end)
    kind,header,size=struct.unpack_from("<HHI",data,pos)
    if header<8 or size<header: raise ManifestError("Invalid Android manifest chunk")
    need(data,pos,size,end)
    return kind,header,size,pos+size

def len8(data,pos,end):
    need(data,pos,1,end); first=data[pos]
    if first&128:
        need(data,pos,2,end); return ((first&127)<<8)|data[pos+1],pos+2
    return first,pos+1

def len16(data,pos,end):
    need(data,pos,2,end); first=struct.unpack_from("<H",data,pos)[0]
    if first&0x8000:
        need(data,pos,4,end); return ((first&0x7fff)<<16)|struct.unpack_from("<H",data,pos+2)[0],pos+4
    return first,pos+2

def string_pool(data,pos,header,end):
    if header<28: raise ManifestError("Truncated Android string pool")
    count,styles,flags,start,styles_start=struct.unpack_from("<IIIII",data,pos+8)
    if count>100000 or styles>100000: raise ManifestError("Android string pool too large")
    table=pos+header; table_size=(count+styles)*4; need(data,table,table_size,end)
    base=pos+start
    if start<header+table_size or base>end: raise ManifestError("Invalid Android string pool offset")
    if styles_start and not (base<=pos+styles_start<=end): raise ManifestError("Invalid Android style offset")
    out=[]
    for i in range(count):
        p=base+struct.unpack_from("<I",data,table+i*4)[0]
        if p<base or p>=end: raise ManifestError("Invalid Android string offset")
        if flags&0x100:
            _,p=len8(data,p,end); n,p=len8(data,p,end); need(data,p,n+1,end)
            raw=data[p:p+n]
            if data[p+n]!=0: raise ManifestError("Unterminated Android UTF-8 string")
            out.append(raw.decode("utf-8"))
        else:
            n,p=len16(data,p,end); n*=2; need(data,p,n+2,end)
            raw=data[p:p+n]
            if data[p+n:p+n+2]!=b"\0\0": raise ManifestError("Unterminated Android UTF-16 string")
            out.append(raw.decode("utf-16-le"))
    return out

def get_string(strings,index):
    if index==NO_INDEX: return None
    if index<0 or index>=len(strings): raise ManifestError("Invalid Android string reference")
    return strings[index]

def attr_value(data,pos,strings,end):
    need(data,pos,20,end)
    raw_idx=struct.unpack_from("<I",data,pos+8)[0]
    size,_zero,kind,value=struct.unpack_from("<HBBI",data,pos+12)
    if size<8: raise ManifestError("Invalid Android typed value")
    raw=get_string(strings,raw_idx)
    if raw is not None: return raw
    if kind==TYPE_STRING: return get_string(strings,value)
    if kind==TYPE_INT_DEC: return str(value)
    if kind==TYPE_INT_HEX: return hex(value)
    if kind==TYPE_INT_BOOLEAN: return "true" if value else "false"
    return None

def parse_manifest(data: bytes) -> dict[str,Any]:
    if len(data)<8: raise ManifestError("Truncated binary manifest")
    doc_type,doc_header,doc_size=struct.unpack_from("<HHI",data,0)
    if doc_type!=XML_TYPE or doc_header<8 or doc_size!=len(data):
        raise ManifestError("Not a valid binary Android XML manifest")
    strings=None; stack=[]; root=None; sdk=None; app=None; permissions=set(); root_count=0; pos=doc_header
    while pos<doc_size:
        kind,header,size,end=read_chunk(data,pos,doc_size)
        if kind==STRING_POOL:
            if strings is not None: raise ManifestError("Duplicate Android string pool")
            strings=string_pool(data,pos,header,end)
        elif kind==START_ELEMENT:
            if strings is None or header<16 or size<header+20: raise ManifestError("Invalid Android start element")
            name=get_string(strings,struct.unpack_from("<I",data,pos+20)[0])
            if not name: raise ManifestError("Unnamed Android element")
            start,stride,count=struct.unpack_from("<HHH",data,pos+24)
            if start<20 or stride<20 or count>4096: raise ManifestError("Invalid Android attributes")
            base=pos+header+start; need(data,base,stride*count,end); attrs={}
            for i in range(count):
                p=base+i*stride; key=get_string(strings,struct.unpack_from("<I",data,p+4)[0])
                if not key or key in attrs: raise ManifestError("Invalid or duplicate Android attribute")
                attrs[key]=attr_value(data,p,strings,end)
            if name=="manifest":
                root_count+=1
                if root_count!=1 or stack: raise ManifestError("Invalid manifest root")
                root=attrs
            elif name=="uses-sdk":
                if not stack or stack[-1]!="manifest" or sdk is not None: raise ManifestError("Unexpected uses-sdk element")
                sdk=attrs
            elif name=="application":
                if not stack or stack[-1]!="manifest" or app is not None: raise ManifestError("Unexpected application element")
                app=attrs
            elif name in {"uses-permission", "uses-permission-sdk-23", "uses-permission-sdk-m"}:
                if not stack or stack[-1]!="manifest": raise ManifestError("Unexpected uses-permission element")
                permission=attrs.get("name")
                if isinstance(permission,str) and permission: permissions.add(permission)
            stack.append(name)
        elif kind==END_ELEMENT:
            if strings is None or header<16 or size<header+8: raise ManifestError("Invalid Android end element")
            name=get_string(strings,struct.unpack_from("<I",data,pos+20)[0])
            if not stack or stack[-1]!=name: raise ManifestError("Invalid Android element nesting")
            stack.pop()
        pos=end
    if strings is None or root_count!=1 or stack or root is None: raise ManifestError("Incomplete Android manifest")
    package=root.get("package")
    if not isinstance(package,str) or len(package)>255 or not PACKAGE_RE.fullmatch(package):
        raise ManifestError("Missing or invalid Android package name")
    label=(app or {}).get("label")
    return {
        "Package":package,
        "App Name":label if label and not label.startswith("@") else package,
        "Version":root.get("versionName") or "Not specified",
        "Version Code":root.get("versionCode") or "Not specified",
        "Minimum Android API":(sdk or {}).get("minSdkVersion") or "Not specified",
        "Target Android API":(sdk or {}).get("targetSdkVersion") or "Not specified",
        "Package Type":"Split APK" if root.get("split") else "Base APK",
        "Manifest":"Valid Android binary XML",
        "Requested Permissions":str(len(permissions)),
        "Internet Permission":"Declared" if "android.permission.INTERNET" in permissions else "Not declared",
    }

ELF_MACHINES = {
    3: "x86",
    40: "ARM",
    62: "x86_64",
    183: "ARM64",
}


def inspect_elf_header(data: bytes) -> dict[str, Any] | None:
    """Parse bounded ELF metadata and PT_LOAD alignments without executing a library."""
    if len(data) < 16 or data[:4] != bytes((0x7F, 0x45, 0x4C, 0x46)):
        return None
    elf_class, encoding, version = data[4], data[5], data[6]
    if elf_class not in {1, 2} or encoding not in {1, 2} or version != 1:
        return None
    endian = "<" if encoding == 1 else ">"
    try:
        if elf_class == 2:
            if len(data) < 64:
                return None
            machine = struct.unpack_from(endian + "H", data, 18)[0]
            phoff = struct.unpack_from(endian + "Q", data, 32)[0]
            phentsize, phnum = struct.unpack_from(endian + "HH", data, 54)
            expected_entry_size, align_offset, align_format = 56, 48, "Q"
        else:
            if len(data) < 52:
                return None
            machine = struct.unpack_from(endian + "H", data, 18)[0]
            phoff = struct.unpack_from(endian + "I", data, 28)[0]
            phentsize, phnum = struct.unpack_from(endian + "HH", data, 42)
            expected_entry_size, align_offset, align_format = 32, 28, "I"
    except struct.error:
        return None

    if phentsize < expected_entry_size or phnum > 4096:
        return None
    if phoff + phentsize * phnum > len(data):
        return None

    alignments = []
    for index in range(phnum):
        entry = phoff + index * phentsize
        try:
            p_type = struct.unpack_from(endian + "I", data, entry)[0]
            if p_type == 1:  # PT_LOAD
                alignments.append(struct.unpack_from(endian + align_format, data, entry + align_offset)[0])
        except struct.error:
            return None

    return {
        "architecture": ELF_MACHINES.get(machine, f"ELF machine {machine}"),
        "load_alignments": alignments,
    }



def inspect_apk(path: Path) -> dict[str,str]:
    """Inspect APK structure and Android binary XML without extraction or execution."""
    try:
        with zipfile.ZipFile(path) as archive:
            entries=archive.infolist()
            if not entries or len(entries)>50000: raise HTTPException(422,"APK archive has an invalid number of entries")
            seen=set(); expanded=0; manifests=[]; dex=0; native_abis=set(); native_libraries=0
            native_elf_arches=set(); alignment_issues=[]; unreadable_native=[]
            for item in entries:
                name=item.filename; pure=PurePosixPath(name); parts=name.rstrip("/").split("/")
                if not name or "\0" in name or "\\" in name or name.startswith("/") or pure.is_absolute() or any(x in {"",".",".."} for x in parts) or any(":" in x for x in parts):
                    raise HTTPException(422,"APK contains an unsafe archive path")
                key=str(pure).casefold()
                if key in seen: raise HTTPException(422,"APK contains duplicate archive paths")
                seen.add(key)
                mode=(item.external_attr>>16)&0xffff
                if mode and (mode&0o170000)==0o120000: raise HTTPException(422,"APK contains a symbolic link")
                if item.flag_bits&1: raise HTTPException(422,"Encrypted ZIP entries are not supported")
                if not item.is_dir():
                    expanded+=item.file_size
                    if expanded>1024*1024*1024: raise HTTPException(413,"APK expands beyond the inspection limit")
                    if item.file_size>1048576 and item.compress_size==0: raise HTTPException(422,"APK contains an invalid compressed entry")
                    if item.compress_size and item.file_size/item.compress_size>500: raise HTTPException(422,"APK contains a suspicious compression ratio")
                if name=="AndroidManifest.xml" and not item.is_dir(): manifests.append(item)
                if re.fullmatch(r"classes(?:[2-9]|[1-9][0-9]+)?\.dex",name): dex+=1
                native_match=re.fullmatch(r"lib/([^/]+)/[^/]+\.so",name)
                if native_match:
                    native_abis.add(native_match.group(1))
                    native_libraries+=1
                    try:
                        with archive.open(item) as library:
                            elf = inspect_elf_header(library.read(1024 * 1024))
                    except (OSError, zipfile.BadZipFile):
                        elf = None
                    if elf is None:
                        unreadable_native.append(name)
                    else:
                        native_elf_arches.add(elf["architecture"])
                        load_alignments = elf["load_alignments"]
                        if not load_alignments:
                            unreadable_native.append(name)
                        elif any(value < 16384 or (value & (value - 1)) != 0 for value in load_alignments):
                            minimum = min(load_alignments)
                            alignment_issues.append(f"{name} (minimum PT_LOAD p_align={minimum:#x})")
            if len(manifests)!=1: raise HTTPException(422,"APK must contain exactly one AndroidManifest.xml")
            manifest=manifests[0]
            if not 0<manifest.file_size<=4*1024*1024: raise HTTPException(422,"APK AndroidManifest.xml has an invalid size")
            try: metadata=parse_manifest(archive.read(manifest))
            except (ValueError,UnicodeError,struct.error) as exc:
                raise HTTPException(422,"APK contains an invalid Android binary manifest") from exc
            metadata.update({
                "Archive":"Valid APK ZIP structure",
                "DEX Files":str(dex),
                "Native ABIs":", ".join(sorted(native_abis)) if native_abis else "None",
                "Native Libraries":str(native_libraries),
                "Native ELF Architectures":", ".join(sorted(native_elf_arches)) if native_elf_arches else "Unknown",
                "16 KB ELF Alignment":(
                    "No native libraries"
                    if native_libraries == 0
                    else "Not 16 KB compatible: " + "; ".join(alignment_issues)
                    if alignment_issues
                    else "Unverified: " + "; ".join(unreadable_native)
                    if unreadable_native
                    else "All PT_LOAD segments are 16 KB aligned"
                ),
                "Runtime":"Local Android Emulator host agent",
                "Execution":"Install and launch through the local AVD when the host agent is ready",
            })
            return metadata
    except zipfile.BadZipFile as exc:
        raise HTTPException(422,"Uploaded file is not a valid APK ZIP archive") from exc
    except OSError as exc:
        raise HTTPException(422,"Could not read the uploaded APK archive") from exc
