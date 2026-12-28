use metal2vulkan::device::{Device, DeviceDescription};
use metal2vulkan::library::Library;
use metal2vulkan::pipeline::{FunctionDescriptor, StageSource};
use air2_naga::{CompileOptions, MetallibArchive, ShaderStageKind};
use metal2vulkan::Budget;
use wasm_bindgen::prelude::*;

fn js_error(error: impl core::fmt::Debug) -> JsValue {
    JsValue::from_str(&format!("{error:?}"))
}

fn spirv_bytes(words: &[u32]) -> Vec<u8> {
    let mut output = Vec::with_capacity(words.len() * 4);
    for word in words {
        output.extend_from_slice(&word.to_le_bytes());
    }
    output
}

fn normalize_spirv_for_wgsl(words: &[u32]) -> Result<Vec<u32>, String> {
    // metal2vulkan declares PhysicalStorageBufferAddresses even for shaders that do not use
    // physical pointers. WebGPU has no physical-address equivalent. Strip only the unused
    // declaration; refuse modules with actual PhysicalStorageBuffer pointer types.
    const OP_EXTENSION: u16 = 10;
    const OP_MEMORY_MODEL: u16 = 14;
    const OP_CAPABILITY: u16 = 17;
    const OP_TYPE_POINTER: u16 = 32;
    const OP_TYPE_FORWARD_POINTER: u16 = 39;
    const OP_DECORATE: u16 = 71;
    const PHYSICAL_STORAGE_BUFFER_ADDRESSES: u32 = 5347;
    const PHYSICAL_STORAGE_BUFFER_64: u32 = 5348;
    const PHYSICAL_STORAGE_BUFFER: u32 = 5349;
    const RESTRICT_POINTER: u32 = 5355;
    const ALIASED_POINTER: u32 = 5356;

    if words.len() < 5 {
        return Err("SPIR-V module is shorter than its five-word header".into());
    }

    let mut offset = 5;
    let mut physical_pointer_types = 0usize;
    while offset < words.len() {
        let instruction = words[offset];
        let word_count = (instruction >> 16) as usize;
        let opcode = (instruction & 0xffff) as u16;
        if word_count == 0 || offset + word_count > words.len() {
            return Err("SPIR-V instruction stream has an invalid word count".into());
        }
        if opcode == OP_TYPE_POINTER && word_count >= 4
            && words[offset + 2] == PHYSICAL_STORAGE_BUFFER {
            physical_pointer_types += 1;
        }
        if opcode == OP_TYPE_FORWARD_POINTER && word_count >= 3
            && words[offset + 2] == PHYSICAL_STORAGE_BUFFER {
            physical_pointer_types += 1;
        }
        offset += word_count;
    }

    if physical_pointer_types != 0 {
        return Err(format!(
            "WebGPU cannot represent {physical_pointer_types} PhysicalStorageBuffer pointer type(s); refusing to strip live pointer semantics"
        ));
    }

    let mut normalized = words[..5].to_vec();
    offset = 5;
    while offset < words.len() {
        let instruction = words[offset];
        let word_count = (instruction >> 16) as usize;
        let opcode = (instruction & 0xffff) as u16;
        let operands = &words[offset..offset + word_count];

        if opcode == OP_CAPABILITY && word_count >= 2
            && operands[1] == PHYSICAL_STORAGE_BUFFER_ADDRESSES {
            // Unused capability: no physical pointer types or accesses exist in this module.
        } else if opcode == OP_EXTENSION && word_count >= 2 {
            let bytes: Vec<u8> = operands[1..].iter()
                .flat_map(|word| word.to_le_bytes())
                .collect();
            let name = bytes.split(|byte| *byte == 0).next().unwrap_or_default();
            if name != b"SPV_KHR_physical_storage_buffer"
                && name != b"SPV_EXT_physical_storage_buffer" {
                normalized.extend_from_slice(operands);
            }
        } else if opcode == OP_MEMORY_MODEL && word_count >= 3
            && operands[1] == PHYSICAL_STORAGE_BUFFER_64 {
            normalized.push(instruction);
            normalized.push(0); // Logical addressing is equivalent when no physical pointers exist.
            normalized.extend_from_slice(&operands[2..]);
        } else if opcode == OP_DECORATE && word_count >= 3
            && (operands[2] == RESTRICT_POINTER || operands[2] == ALIASED_POINTER) {
            // Pointer-only decorations have no target once physical pointers are absent.
        } else {
            normalized.extend_from_slice(operands);
        }
        offset += word_count;
    }
    Ok(normalized)
}

fn spirv_to_wgsl_text(spirv_bytes: &[u8]) -> Result<String, String> {
    if spirv_bytes.is_empty() || spirv_bytes.len() % 4 != 0 {
        return Err("SPIR-V input must contain complete 32-bit words".into());
    }

    let words: Vec<u32> = spirv_bytes
        .chunks_exact(4)
        .map(|chunk| u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect();
    let words = normalize_spirv_for_wgsl(&words)?;
    let options = naga::front::spv::Options::default();
    let module = naga::front::spv::Frontend::new(words.iter().copied(), &options)
        .parse()
        .map_err(|error| format!("SPIR-V parsing failed: {error:?}"))?;
    let info = naga::valid::Validator::new(
        naga::valid::ValidationFlags::all(),
        naga::valid::Capabilities::all(),
    )
    .validate(&module)
    .map_err(|error| format!("SPIR-V validation failed: {error:?}"))?;
    naga::back::wgsl::write_string(&module, &info, naga::back::wgsl::WriterFlags::empty())
        .map_err(|error| format!("WGSL generation failed: {error:?}"))
}

fn translate_render_pipeline_inner(
    metallib_bytes: &[u8],
    vertex_entry: &str,
    fragment_entry: &str,
) -> Result<Vec<u8>, String> {
    if metallib_bytes.is_empty() {
        return Err("Metal library input is empty".into());
    }
    if vertex_entry.trim().is_empty() || fragment_entry.trim().is_empty() {
        return Err("Vertex and fragment entry points are required".into());
    }

    // Unlike the Vulkan-oriented translator, air2 lowers AIR directly into Naga's
    // logical resource model and emits WGSL. This avoids PhysicalStorageBuffer
    // pointers, which WebGPU cannot represent.
    let options = CompileOptions::default();
    let vertex = air2_naga::compile_metallib_shader_to_wgsl(
        metallib_bytes,
        vertex_entry,
        Some(ShaderStageKind::Vertex),
        &options,
    )
    .map_err(|error| format!("Vertex function {vertex_entry}: {error:?}"))?;
    let fragment = air2_naga::compile_metallib_shader_to_wgsl(
        metallib_bytes,
        fragment_entry,
        Some(ShaderStageKind::Fragment),
        &options,
    )
    .map_err(|error| format!("Fragment function {fragment_entry}: {error:?}"))?;

    if vertex.stage != ShaderStageKind::Vertex || fragment.stage != ShaderStageKind::Fragment {
        return Err("AIR compiler returned an unexpected render stage".into());
    }
    if vertex.wgsl.is_empty() || fragment.wgsl.is_empty() {
        return Err("AIR compiler returned an empty WGSL module".into());
    }

    // Binary framing: u32 vertex length, u32 fragment length, then both UTF-8 WGSL modules.
    let vertex_bytes = vertex.wgsl.as_bytes();
    let fragment_bytes = fragment.wgsl.as_bytes();
    let mut output = Vec::with_capacity(8 + vertex_bytes.len() + fragment_bytes.len());
    output.extend_from_slice(&(vertex_bytes.len() as u32).to_le_bytes());
    output.extend_from_slice(&(fragment_bytes.len() as u32).to_le_bytes());
    output.extend_from_slice(vertex_bytes);
    output.extend_from_slice(fragment_bytes);
    Ok(output)
}

/// Compile a precompiled Metal library's vertex and fragment functions to WebGPU WGSL.
///
/// A successful result proves AIR parsing, render-stage lowering and WGSL validation. Browser
/// resource binding, pipeline state and draw integration remain separate acceptance steps.
#[wasm_bindgen]
pub fn translate_render_pipeline(
    metallib_bytes: &[u8],
    vertex_entry: &str,
    fragment_entry: &str,
) -> Result<Vec<u8>, JsValue> {
    translate_render_pipeline_inner(metallib_bytes, vertex_entry, fragment_entry)
        .map_err(|error| JsValue::from_str(&error))
}

/// Translate one Metal AIR compute entry point to little-endian SPIR-V bytes.
///
/// This is an intermediate compiler stage. The caller must still convert SPIR-V to WGSL and
/// create a WebGPU pipeline; it is not a complete iOS renderer.
#[wasm_bindgen]
pub fn translate_compute(
    air_bitcode: &[u8],
    device_profile_json: &str,
    entry_point: &str,
) -> Result<Vec<u8>, JsValue> {
    if air_bitcode.is_empty() {
        return Err(JsValue::from_str("AIR input is empty"));
    }
    if entry_point.trim().is_empty() {
        return Err(JsValue::from_str("Compute entry point is empty"));
    }

    let description =
        DeviceDescription::from_khronos_json(device_profile_json, None).map_err(js_error)?;
    let device = Device::from_queries(description).map_err(js_error)?;
    let library = Library::from_air(air_bitcode).map_err(js_error)?;
    let function = library.function(entry_point).map_err(js_error)?;
    let descriptor =
        metal2vulkan::pipeline::ComputePipelineDescriptor::new(StageSource::Function(
            FunctionDescriptor::new(function),
        ));
    let pipeline = device
        .compile_compute_pipeline(&descriptor, &Budget::standard())
        .map_err(js_error)?;
    let output = spirv_bytes(&pipeline.stage.spirv);
    if output.is_empty() {
        return Err(JsValue::from_str("Translator returned an empty SPIR-V module"));
    }
    Ok(output)
}

/// Convert a little-endian SPIR-V module into validated WGSL for WebGPU.
#[wasm_bindgen]
pub fn spirv_to_wgsl(spirv_bytes: &[u8]) -> Result<String, JsValue> {
    spirv_to_wgsl_text(spirv_bytes).map_err(|error| JsValue::from_str(&error))
}



fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c < ' ' => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn stage_name(stage: ShaderStageKind) -> &'static str {
    match stage {
        ShaderStageKind::Vertex => "vertex",
        ShaderStageKind::Fragment => "fragment",
        ShaderStageKind::Compute => "compute",
    }
}

/// Inspect the function table of a precompiled Metal library without executing it.
#[wasm_bindgen]
pub fn inspect_metallib(metallib_bytes: &[u8]) -> Result<String, JsValue> {
    let archive = MetallibArchive::parse(metallib_bytes)
        .map_err(|error| JsValue::from_str(&format!("Metallib inspection failed: {error:?}")))?;
    let functions = archive.functions.iter().filter_map(|function| {
        let stage = ShaderStageKind::from_fn_type(function.fn_type)?;
        Some(format!(
            "{{\"name\":{},\"stage\":{},\"airBytes\":{}}}",
            json_string(function.name),
            json_string(stage_name(stage)),
            function.bitcode.len()
        ))
    }).collect::<Vec<_>>().join(",");
    Ok(format!("{{\"functions\":[{}]}}", functions))
}

/// Compile one precompiled Metal function to validated WGSL and return its stage metadata.
#[wasm_bindgen]
pub fn compile_metallib_function(
    metallib_bytes: &[u8],
    entry_name: &str,
) -> Result<String, JsValue> {
    if entry_name.trim().is_empty() {
        return Err(JsValue::from_str("Metal entry point is required"));
    }
    let archive = MetallibArchive::parse(metallib_bytes)
        .map_err(|error| JsValue::from_str(&format!("Metallib inspection failed: {error:?}")))?;
    let function = archive.functions.iter().find(|function| function.name == entry_name)
        .ok_or_else(|| JsValue::from_str(&format!("Metal function {entry_name} was not found")))?;
    let stage = ShaderStageKind::from_fn_type(function.fn_type)
        .ok_or_else(|| JsValue::from_str(&format!("Metal function {entry_name} has an unsupported stage")))?;
    let compiled = air2_naga::compile_metallib_shader_to_wgsl(
        metallib_bytes, entry_name, Some(stage), &CompileOptions::default()
    ).map_err(|error| JsValue::from_str(&format!("Metal function {entry_name}: {error:?}")))?;
    let graphics = &compiled.graphics;
    let buffers = compiled.bindings.iter().map(|item| format!(
        "{{\"group\":{},\"binding\":{},\"readOnly\":{},\"atomic\":{},\"metalIndex\":{}}}",
        item.group, item.binding, item.read_only, item.atomic,
        item.binding.saturating_sub(64)
    )).collect::<Vec<_>>().join(",");
    let textures = graphics.textures.iter().map(|item| format!(
        "{{\"group\":{},\"binding\":{},\"metalSlot\":{},\"dimension\":{},\"sampleKind\":{},\"access\":{},\"storage\":{},\"storageFormat\":{},\"name\":{}}}",
        item.group, item.binding, item.metal_slot,
        json_string(&format!("{:?}", item.dim)),
        json_string(&format!("{:?}", item.sample_kind)),
        json_string(&format!("{:?}", item.access)),
        item.is_storage,
        item.storage_format.as_ref().map(|value| json_string(&format!("{value:?}"))).unwrap_or_else(|| "null".to_string()),
        json_string(&item.name)
    )).collect::<Vec<_>>().join(",");
    let samplers = graphics.samplers.iter().map(|item| format!(
        "{{\"group\":{},\"binding\":{},\"metalSlot\":{},\"comparison\":{},\"constexpr\":{},\"name\":{}}}",
        item.group, item.binding, item.metal_slot, item.comparison, item.is_constexpr, json_string(&item.name)
    )).collect::<Vec<_>>().join(",");
    let vertex_inputs = graphics.vertex_inputs.iter().map(|item| format!(
        "{{\"location\":{},\"name\":{},\"type\":{},\"components\":{},\"scalar\":{}}}",
        item.location, json_string(&item.name), json_string(&item.type_name), item.components,
        json_string(&format!("{:?}", item.scalar))
    )).collect::<Vec<_>>().join(",");
    let varyings = graphics.varyings.iter().map(|item| format!(
        "{{\"location\":{},\"name\":{},\"type\":{},\"interpolation\":{},\"sampling\":{},\"userTag\":{}}}",
        item.location, json_string(&item.name), json_string(&item.type_name),
        json_string(&format!("{:?}", item.interpolation)),
        json_string(&format!("{:?}", item.sampling)), json_string(&item.user_tag)
    )).collect::<Vec<_>>().join(",");
    let color_outputs = graphics.color_outputs.iter().map(|item| format!(
        "{{\"location\":{},\"name\":{},\"type\":{}}}",
        item.location, json_string(&item.name), json_string(&item.type_name)
    )).collect::<Vec<_>>().join(",");
    let color_inputs = graphics.color_inputs.iter().map(|item| format!(
        "{{\"index\":{},\"group\":{},\"binding\":{},\"name\":{},\"type\":{}}}",
        item.index, item.group, item.binding, json_string(&item.name), json_string(&item.type_name)
    )).collect::<Vec<_>>().join(",");
    let mut entry_bindings = Vec::new();
    for item in &compiled.bindings {
        let metal_index = item.binding.saturating_sub(64);
        entry_bindings.push(format!(
            "{{\"kind\":\"Buffer\",\"member\":{},\"metal_index\":{},\"descriptor\":{{\"set\":{},\"binding\":{}}}}}",
            metal_index, metal_index, item.group, item.binding
        ));
    }
    for item in &graphics.textures {
        entry_bindings.push(format!(
            "{{\"kind\":\"Texture\",\"metal_index\":{},\"descriptor\":{{\"set\":{},\"binding\":{}}}}}",
            item.metal_slot, item.group, item.binding
        ));
    }
    for item in &graphics.samplers {
        entry_bindings.push(format!(
            "{{\"kind\":\"Sampler\",\"metal_index\":{},\"descriptor\":{{\"set\":{},\"binding\":{}}}}}",
            item.metal_slot, item.group, item.binding
        ));
    }
    for item in &graphics.vertex_inputs {
        entry_bindings.push(format!(
            "{{\"kind\":\"VertexInput\",\"metal_index\":{},\"location\":{}}}",
            item.location, item.location
        ));
    }
    let varying_kind = if compiled.stage == ShaderStageKind::Vertex { "StageOutput" } else { "StageInput" };
    for item in &graphics.varyings {
        entry_bindings.push(format!(
            "{{\"kind\":{},\"name\":{},\"type\":{},\"location\":{}}}",
            json_string(varying_kind), json_string(&item.name),
            json_string(&item.type_name), item.location
        ));
    }
    let entry_bindings = entry_bindings.join(",");
    let immediate = compiled.immediate_buffer.as_ref().map(|item| format!(
        "{{\"slot\":{},\"sizeBytes\":{}}}", item.slot, item.size_bytes
    )).unwrap_or_else(|| "null".to_string());
    Ok(format!(
        "{{\"entry\":{},\"stage\":{},\"wgsl\":{},\"bindingMask\":{},\"readonlyMask\":{},\"textureMask\":{},\"samplerMask\":{},\"vertexInputMask\":{},\"colorOutputMask\":{},\"buffers\":[{}],\"textures\":[{}],\"samplers\":[{}],\"vertexInputs\":[{}],\"varyings\":[{}],\"colorOutputs\":[{}],\"colorInputs\":[{}],\"entryBindings\":[{}],\"immediateBuffer\":{},\"writesDepth\":{},\"writesStencil\":{},\"usesLayer\":{},\"clipDistanceCount\":{},\"earlyFragmentTests\":{}}}",
        json_string(&compiled.entry_point), json_string(stage_name(compiled.stage)),
        json_string(&compiled.wgsl), compiled.binding_mask(), compiled.readonly_mask(),
        compiled.texture_mask(), compiled.sampler_mask(), graphics.vertex_input_mask(),
        graphics.color_output_mask(), buffers, textures, samplers, vertex_inputs, varyings,
        color_outputs, color_inputs, entry_bindings, immediate, graphics.writes_depth,
        graphics.writes_stencil, graphics.uses_layer, graphics.clip_distance_count,
        graphics.early_fragment_tests
    ))
}


#[cfg(test)]
mod tests {
    use super::{compile_metallib_function, inspect_metallib, translate_render_pipeline_inner};
    use std::fs;

    #[test]
    fn translates_the_pinned_silike_triangle_metallib_when_provided() {
        let Ok(directory) = std::env::var("SILIKE_TRIANGLE_METALLIB_DIR") else {
            eprintln!("Skipping external SiLike sample probe: no metallib directory supplied.");
            return;
        };
        let entries = fs::read_dir(directory).expect("read extracted metallib directory");
        let mut attempts = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("metallib") {
                continue;
            }
            let bytes = fs::read(&path).expect("read metallib");
            match translate_render_pipeline_inner(&bytes, "triangle_vertex", "triangle_fragment") {
                Ok(output) => {
                    let inventory = inspect_metallib(&bytes).expect("inspect Triangle metallib");
                    assert!(inventory.contains("triangle_vertex"));
                    assert!(inventory.contains("triangle_fragment"));
                    let vertex = compile_metallib_function(&bytes, "triangle_vertex")
                        .expect("compile Triangle vertex and serialize reflection");
                    let fragment = compile_metallib_function(&bytes, "triangle_fragment")
                        .expect("compile Triangle fragment and serialize reflection");
                    assert!(vertex.contains(r#""stage":"vertex""#));
                    assert!(fragment.contains(r#""stage":"fragment""#));
                    for reflection in [&vertex, &fragment] {
                        assert!(reflection.contains(r#""entryBindings":["#));
                        assert!(reflection.contains(r#""buffers":["#));
                        assert!(reflection.contains(r#""textures":["#));
                        assert!(reflection.contains(r#""samplers":["#));
                    }
                    assert!(output.len() > 8, "translator returned an empty WGSL pair");
                    let vertex_len = u32::from_le_bytes(output[0..4].try_into().unwrap()) as usize;
                    let fragment_len = u32::from_le_bytes(output[4..8].try_into().unwrap()) as usize;
                    assert_eq!(8 + vertex_len + fragment_len, output.len());
                    assert!(vertex_len > 0 && fragment_len > 0);
                    eprintln!("Translated Triangle stages from {}", path.display());
                    return;
                }
                Err(error) => attempts.push(format!("{}: {error}", path.display())),
            }
        }
        panic!("No extracted SiLike metallib translated Triangle's vertex/fragment pair: {}", attempts.join(" | "));
    }
}
