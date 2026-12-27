use metal2vulkan::device::{Device, DeviceDescription};
use metal2vulkan::library::Library;
use metal2vulkan::metal::PixelFormat;
use metal2vulkan::pipeline::{
    ColorAttachmentDescriptor, FunctionDescriptor, RenderPipelineDescriptor, StageSource,
};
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

fn spirv_to_wgsl_text(spirv_bytes: &[u8]) -> Result<String, String> {
    if spirv_bytes.is_empty() || spirv_bytes.len() % 4 != 0 {
        return Err("SPIR-V input must contain complete 32-bit words".into());
    }

    let words: Vec<u32> = spirv_bytes
        .chunks_exact(4)
        .map(|chunk| u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect();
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

/// Compile a precompiled Metal library's vertex and fragment functions to WebGPU WGSL.
///
/// The pinned runtime-floor profile is a conservative Vulkan 1.3 compilation target. This
/// function is a translation probe: a successful result means both AIR stages were compiled and
/// converted to validated WGSL, not that the browser pipeline's resource bindings are integrated.
#[wasm_bindgen]
pub fn translate_render_pipeline(
    metallib_bytes: &[u8],
    vertex_entry: &str,
    fragment_entry: &str,
) -> Result<Vec<u8>, JsValue> {
    if metallib_bytes.is_empty() {
        return Err(JsValue::from_str("Metal library input is empty"));
    }
    if vertex_entry.trim().is_empty() || fragment_entry.trim().is_empty() {
        return Err(JsValue::from_str("Vertex and fragment entry points are required"));
    }

    let description = DeviceDescription::from_khronos_json(
        include_str!("../profiles/runtime-floor.json"),
        None,
    )
    .map_err(js_error)?;
    let device = Device::from_queries(description).map_err(js_error)?;
    let library = Library::parse(metallib_bytes).map_err(js_error)?;
    let vertex = library.function(vertex_entry).map_err(js_error)?;
    let fragment = library.function(fragment_entry).map_err(js_error)?;

    let mut descriptor =
        RenderPipelineDescriptor::new(StageSource::Function(FunctionDescriptor::new(vertex)));
    descriptor.fragment = Some(StageSource::Function(FunctionDescriptor::new(fragment)));
    descriptor.color_attachments[0] =
        Some(ColorAttachmentDescriptor::new(PixelFormat::BGRA8Unorm));
    let pipeline = device
        .compile_render_pipeline(&descriptor, &Budget::standard())
        .map_err(js_error)?;

    if pipeline.stages.len() != 2 {
        return Err(JsValue::from_str(&format!(
            "Expected vertex and fragment stages; translator returned {} stages",
            pipeline.stages.len()
        )));
    }
    let vertex_wgsl = spirv_to_wgsl_text(&spirv_bytes(&pipeline.stages[0].spirv))
        .map_err(|error| JsValue::from_str(&format!("Vertex stage: {error}")))?;
    let fragment_wgsl = spirv_to_wgsl_text(&spirv_bytes(&pipeline.stages[1].spirv))
        .map_err(|error| JsValue::from_str(&format!("Fragment stage: {error}")))?;

    // Binary framing: u32 vertex length, u32 fragment length, then both UTF-8 WGSL modules.
    let vertex_bytes = vertex_wgsl.as_bytes();
    let fragment_bytes = fragment_wgsl.as_bytes();
    let mut output = Vec::with_capacity(8 + vertex_bytes.len() + fragment_bytes.len());
    output.extend_from_slice(&(vertex_bytes.len() as u32).to_le_bytes());
    output.extend_from_slice(&(fragment_bytes.len() as u32).to_le_bytes());
    output.extend_from_slice(vertex_bytes);
    output.extend_from_slice(fragment_bytes);
    Ok(output)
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
