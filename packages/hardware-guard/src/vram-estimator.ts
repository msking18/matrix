/**
 * @fileoverview Pre-flight GPU VRAM footprint estimator combining quantized model
 * weights, context-scaled KV cache memory, and runtime scratch overhead.
 */

const BYTES_TO_MB = 1_000_000_000 / (1024 * 1024);
const KV_MB_PER_BILLION_PER_TOKEN = 0.0015;
const RUNTIME_OVERHEAD_MB = 512;

/** Input parameters for estimating a local model's GPU VRAM requirement. */
export interface VramEstimationParams {
  /** Model parameter count in billions (e.g. `7`, `14`, `32`, `70`). */
  parameterBillions: number;
  /** Quantization tag or format (e.g. `q4_k_m`, `q5`, `q6`, `q8`, `fp8`, `fp16`, `bf16`). */
  quantization: string;
  /** Target context window size (`num_ctx`) in tokens. */
  contextTokens: number;
}

const QUANT_BYTES_PER_PARAM: ReadonlyArray<[RegExp, number]> = [
  [/(?:^|[^a-z0-9])(?:fp32|f32)(?:[^a-z0-9]|$)/i, 4.05],
  [/(?:^|[^a-z0-9])(?:fp16|bf16|f16)(?:[^a-z0-9]|$)/i, 2.05],
  [/(?:q8|fp8)/i, 1.05],
  [/q6/i, 0.82],
  [/q5/i, 0.72],
  [/(?:q4|iq4)/i, 0.58],
  [/(?:q3|iq3)/i, 0.46],
  [/(?:q2|iq2)/i, 0.35],
];

function resolveBytesPerParam(quantization: string): number {
  const normalized = quantization.trim();
  for (const [pattern, bytesPerParam] of QUANT_BYTES_PER_PARAM) {
    if (pattern.test(normalized)) {
      return bytesPerParam;
    }
  }
  return 0.72;
}

/**
 * Estimates total required GPU VRAM in megabytes for a model given its parameter
 * count, quantization format, and requested context window length.
 */
export function estimateModelVramMb(params: VramEstimationParams): number {
  const parameterBillions = Number.isFinite(params.parameterBillions) ? Math.max(0, params.parameterBillions) : 0;
  const contextTokens = Number.isFinite(params.contextTokens) ? Math.max(0, params.contextTokens) : 0;
  const bytesPerParam = resolveBytesPerParam(params.quantization);

  const weightsMb = parameterBillions * bytesPerParam * BYTES_TO_MB;
  const kvCacheMb = parameterBillions * contextTokens * KV_MB_PER_BILLION_PER_TOKEN;

  return Math.ceil(weightsMb + kvCacheMb + RUNTIME_OVERHEAD_MB);
}
