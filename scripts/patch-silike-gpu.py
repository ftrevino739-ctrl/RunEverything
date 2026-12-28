#!/usr/bin/env python3
"""Patch the pinned Apache-2.0 SiLike GPU shell to use RunEverything's AIR/WGSL bridge."""
from __future__ import annotations

import argparse
from pathlib import Path

MARKER = "// RunEverything AIR-to-WGSL bridge integration"


def replace_once(source: str, old: str, new: str, label: str) -> str:
    count = source.count(old)
    if count != 1:
        raise ValueError(f"Expected exactly one {label} marker; found {count}.")
    return source.replace(old, new, 1)


def patch(source: str) -> str:
    if MARKER in source:
        return source

    source = replace_once(
        source,
        "export async function createGpu({log = console.warn, shadersURL, wgslURL} = {}) {",
        "export async function createGpu({log = console.warn, shadersURL, wgslURL, "
        "metalBridgeURL = new URL('./metal2vulkan_bridge.js', import.meta.url).href} = {}) {",
        "createGpu options",
    )
    source = replace_once(
        source,
        "    let compilers;\n    const loadCompilers = () => compilers ??= (async () => {",
        """    let compilers;
    // RunEverything AIR-to-WGSL bridge integration
    let metalBridge;
    const loadMetalBridge = () => metalBridge ??= (async () => {
        const module = await import(metalBridgeURL);
        await module.default(new URL('./metal2vulkan_bridge_bg.wasm', metalBridgeURL));
        return module;
    })();
    const loadCompilers = () => compilers ??= (async () => {""",
        "compiler loader",
    )
    source = replace_once(
        source,
        "    const device = await adapter.requestDevice({requiredFeatures, requiredLimits});",
        """    const device = await adapter.requestDevice({requiredFeatures, requiredLimits});
    try {
        const destroy = device.destroy.bind(device);
        device.destroy = () => { log('NEO_DARWIN_GPU device.destroy called ' + new Error().stack); return destroy(); };
    } catch (error) { log('NEO_DARWIN_GPU device.destroy instrumentation unavailable: ' + error); }""",
        "WebGPU device destroy diagnostics",
    )
    source = replace_once(
        source,
        "return {device, name, features: device.features, loadCompilers, shaderCache, log, instance: memory => new Bridge({device, name, loadCompilers, shaderCache, log}, memory)};",
        "return {device, name, features: device.features, loadCompilers, loadMetalBridge, shaderCache, log, instance: memory => new Bridge({device, name, loadCompilers, loadMetalBridge, shaderCache, log}, memory)};",
        "GPU bridge factory return",
    )
    source = replace_once(
        source,
        r"            } else if (/^global_\d+$/.test(word)) used.add(word);",
        "            } else if (found.some(binding => binding.name === word)) used.add(word);",
        "WGSL resource reference detection",
    )
    source = replace_once(
        source,
        """                const gpu = this.device.createBuffer({size: Math.max(4, Math.ceil(bytes.length / 4) * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX, mappedAtCreation: true});
                new Uint8Array(gpu.getMappedRange()).set(bytes);
                gpu.unmap();""",
        """                const size = Math.max(4, Math.ceil(bytes.length / 4) * 4);
                const gpu = this.device.createBuffer({size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST});
                this.device.queue.writeBuffer(gpu, 0, bytes);""",
        "inline render-pass buffer upload",
    )
    source = replace_once(
        source,
        """        this.memory = null;
        this.window = null;""",
        """        this.log('NEO_DARWIN_GPU bridge dispose');
        this.memory = null;
        this.window = null;""",
        "bridge disposal diagnostics",
    )
    start = "        case OP.NEW_LIBRARY: {"
    end = "        case OP.NEW_LIBRARY_SOURCE: return this.librarySource(r, w);"
    if source.count(start) != 1 or source.count(end) != 1:
        raise ValueError("Expected exactly one NEW_LIBRARY switch arm.")
    begin = source.index(start)
    finish = source.index(end, begin)
    source = source[:begin] + "        case OP.NEW_LIBRARY: return this.metallibLibrary(r, w, aux);\n" + source[finish:]

    method = r"""
    // Compile the prebuilt AIR library serialized in CALL.request, then build the same function records as NEW_LIBRARY_SOURCE.
    async metallibLibrary(r, w, aux) {
        const device = r.u32(), length = r.u32();
        this.get(device, 'device');
        if (!length) failure(INVAL, 'a precompiled Metal library has no payload');
        // NEW_LIBRARY serializes the AIR bytes after its device and length fields in CALL.request.
        // CALL.aux is reserved for operations that explicitly carry an auxiliary memory pointer.
        const bytes = r.take(length).slice();
        const compiler = await this.loadMetalBridge();
        const inventory = JSON.parse(compiler.inspect_metallib(bytes));
        const functions = new Map();
        for (const item of inventory.functions ?? []) {
            const stage = item.stage === 'vertex' ? 0 : item.stage === 'fragment' ? 1 : 2;
            if (stage === 2) continue;
            try {
                const reflected = JSON.parse(compiler.compile_metallib_function(bytes, item.name));
                if (reflected.stage !== item.stage || !reflected.wgsl) {
                    failure(INVAL, 'Metal function ' + item.name + ' returned incomplete WGSL reflection');
                }
            const code = reflected.wgsl.replace(/^((?:enable [^;]*;\s*)*)/, '$1diagnostic(off, derivative_uniformity);\n');
            const module = this.device.createShaderModule({code});
            const information = await module.getCompilationInfo();
            const errors = information.messages.filter(message => message.type === 'error');
            if (errors.length) failure(INVAL, 'Metal function ' + item.name + ': ' + errors[0].message);
            const visibility = stage ? GPUShaderStage.FRAGMENT : GPUShaderStage.VERTEX;
            const declared = declaredBindings(code, item.name, visibility);
            const bindings = [];
            for (const binding of reflected.entryBindings ?? []) {
                if (!['Buffer', 'Texture', 'Sampler'].includes(binding.kind)) continue;
                const index = binding.descriptor.binding;
                const found = declared.find(entry => entry.group === binding.descriptor.set && entry.binding === index);
                if (found) bindings.push({kind: found.kind, index: binding.metal_index, group: found.group,
                    entry: found.entry, bytes: found.bytes});
            }
            const attributes = new Map();
            for (const binding of reflected.entryBindings ?? []) {
                if (binding.kind === 'VertexInput') attributes.set(binding.metal_index, binding.location);
            }
            const passed = (reflected.entryBindings ?? [])
                .filter(binding => binding.kind === (stage ? 'StageInput' : 'StageOutput'))
                .map(binding => ({name: binding.name, type: binding.type, location: binding.location}));
                this.log('NEO_DARWIN_GPU Metal function ' + item.name + ' stage=' + stage + ' bindings=' + JSON.stringify(bindings.map(binding => ({group: binding.group, binding: binding.entry.binding, kind: binding.kind}))) + ' raw=' + JSON.stringify(reflected.entryBindings ?? []) + ' declared=' + JSON.stringify(declared.map(binding => ({group: binding.group, binding: binding.binding, kind: binding.kind, name: binding.name}))) + ' wgslResources=' + JSON.stringify([...code.matchAll(/@group\([\s\S]{0,220}?;/g)].map(match => match[0])));
                functions.set(item.name, {module, code, entry: item.name, stage, bindings, attributes, passed,
                    linked: new Map(), baseInstance: false});
            } catch (error) {
                this.log('NEO_DARWIN_GPU Metal function ' + item.name + ' did not translate: ' + (error?.message ?? error));
            }
        }
        if (!functions.size) this.log('NEO_DARWIN_GPU Metal library of ' + length + ' bytes contains no supported graphics functions');
        // NEW_LIBRARY returns one handle; unlike NEW_LIBRARY_SOURCE it has no trailing error-length field.
        w.u32(this.insert('library', {functions, empty: functions.size === 0}));
    }

"""
    source = replace_once(source, "    async librarySource(r, w) {", method + "    async librarySource(r, w) {", "librarySource method")
    source = replace_once(
        source,
        "        const layout = groups.map(entries => device.createBindGroupLayout({entries}));",
        "        this.log('NEO_DARWIN_GPU pipeline ' + vertex.entry + '/' + (fragment?.entry ?? 'none') + ' group entries=' + JSON.stringify(groups.map(entries => entries.map(entry => ({binding: entry.binding, visibility: entry.visibility, buffer: entry.buffer, texture: entry.texture, sampler: entry.sampler})))));\n        const layout = groups.map(entries => device.createBindGroupLayout({entries}));",
        "pipeline layout diagnostics",
    )
    return source

    
def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gpu_js", type=Path, help="Path to the installed SiLike gpu.js")
    parser.add_argument("--check", action="store_true", help="Check the patch without writing the file")
    args = parser.parse_args()
    original = args.gpu_js.read_text(encoding="utf-8")
    updated = patch(original)
    if args.check:
        if updated == original:
            print("SiLike GPU bridge patch is already installed.")
        else:
            print("SiLike GPU bridge patch is applicable.")
        return 0
    if updated != original:
        args.gpu_js.write_text(updated, encoding="utf-8", newline="\n")
        print("Installed the AIR-to-WGSL precompiled Metal library path.")
    else:
        print("SiLike GPU bridge patch was already installed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
