/**
 * @fileoverview Barrel exports for `@matrix/hardware-guard` telemetry parsers,
 * VRAM estimator, hardware poller, and pre-flight workload admission controller.
 */

export {
  detectCpuOffloadSpill,
  parseNvidiaSmiCsv,
  parseOllamaPsResponse,
  type CpuOffloadSpillAlert,
  type OllamaPsModelEntry,
  type OllamaPsResponse,
} from './gpu-parsers.ts';

export { estimateModelVramMb, type VramEstimationParams } from './vram-estimator.ts';

export {
  WorkloadAdmissionController,
  type AdmissionThresholds,
  type AdmissionWorkloadRequest,
  type OverflowPolicy,
} from './admission-controller.ts';

export {
  HardwarePoller,
  type GpuProbe,
  type HardwarePollerOptions,
  type HardwareSnapshotListener,
  type LocalRuntimeProbe,
} from './hardware-poller.ts';

export {
  createLiveNvidiaSmiProbe,
  createLiveOllamaPsProbe,
  sampleLiveHostHardware,
  unloadOllamaModel,
  type LiveNvidiaSmiProbeOptions,
  type LiveOllamaPsProbe,
  type LiveOllamaPsProbeOptions,
  type NvidiaSmiExecFileFn,
  type SampleLiveHostHardwareOptions,
} from './live-probes.ts';

export type {
  AdmissionDecision,
  HardwareSnapshot,
  LocalModelRuntimeStatus,
} from '../../shared-types/src/index.ts';
