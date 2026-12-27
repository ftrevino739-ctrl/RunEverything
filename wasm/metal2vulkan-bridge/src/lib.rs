use metal2vulkan::device::{Device, DeviceDescription};
use metal2vulkan::library::Library;
use metal2vulkan::pipeline::{ComputePipelineDescriptor, FunctionDescriptor, StageSource};
use metal2vulkan::Budget;
use wasm_bindgen::prelude::*;

fn js_error(error: impl core::fmt::Debug) -> JsValue {
    JsValue::from_str(&format!("{error:?}"))
}

/// Translate one Metal AIR compute entry point to little-endian SPIR-V bytes.
///
/// This is an intermediate compiler stage. The caller must still convert SPIR-V
/// to WGSL and create a WebGPU pipeline; it is not a complete iOS renderer.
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
        ComputePipelineDescriptor::new(StageSource::Function(FunctionDescriptor::new(function)));
    let pipeline = device
        .compile_compute_pipeline(&descriptor, &Budget::standard())
        .map_err(js_error)?;

    let words = pipeline.stage.spirv;
    if words.is_empty() {
        return Err(JsValue::from_str("Translator returned an empty SPIR-V module"));
    }

    let mut output = Vec::with_capacity(words.len() * 4);
    for word in words.iter() {
        output.extend_from_slice(&word.to_le_bytes());
    }
    Ok(output)
}


/// Convert a little-endian SPIR-V module into validated WGSL for WebGPU.
/// This stage rejects malformed binaries and shader modules that Naga cannot
/// validate; it does not imply that every Metal feature is WebGPU-compatible.
#[wasm_bindgen]
pub fn spirv_to_wgsl(spirv_bytes: &[u8]) -> Result<String, JsValue> {
    if spirv_bytes.is_empty() || spirv_bytes.len() % 4 != 0 {
        return Err(JsValue::from_str("SPIR-V input must contain complete 32-bit words"));
    }

    let words: Vec<u32> = spirv_bytes
        .chunks_exact(4)
        .map(|chunk| u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect();

    let options = naga::front::spv::Options::default();
    let module = naga::front::spv::Frontend::new(words.iter().copied(), &options)
        .parse()
        .map_err(js_error)?;
    let info = naga::valid::Validator::new(
        naga::valid::ValidationFlags::all(),
        naga::valid::Capabilities::all(),
    )
    .validate(&module)
    .map_err(js_error)?;

    naga::back::wgsl::write_string(&module, &info, &naga::back::wgsl::WriterFlags::empty())
        .map_err(js_error)
}
