/**
 * @fileoverview FinOps, Hardware telemetry, local model unload, and Provenance
 * (`getProvenanceTreemap`, `getProvenanceBlame`) builder helpers for `workspace-bootstrap`.
 */
import { existsSync, statSync } from 'node:fs';
import { HardwarePoller, type GpuProbe, type LocalRuntimeProbe } from '../../../../../packages/hardware-guard/src/index.ts';
import type { FinOpsDashboardPayload, FinOpsTimeframe, HardwareDashboardPayload } from '../../ipc/ipc-contracts.ts';
import { buildFinOpsDashboardViewModel } from '../../features/dashboard/finops-dashboard.vm.ts';
import { buildHardwareDashboardViewModel } from '../../features/dashboard/hardware-dashboard.vm.ts';
import { buildRepositoryProvenanceTreemap, type RepositoryProvenanceTreemap } from '../../features/provenance/provenance-treemap.vm.ts';
import { buildMonacoBlameGutter, type MonacoBlameGutterModel, type ProvenanceInspectorPopover } from '../../features/provenance/monaco-blame-gutter.vm.ts';
import { readWorkspaceFileLines } from './bootstrap-helpers.ts';
import { collectRegisteredProjectUsage } from './project-usage-rollup.helper.ts';
import { resolveScopedReadPath } from './workspace-scope.helper.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { WorkspaceRuntime } from './workspace-runtime.ts';

/** Blame gutter response combining `MonacoBlameGutterModel` with file list, real lines, and popovers. */
export interface ProvenanceBlamePayload extends MonacoBlameGutterModel {
  availableFiles: string[]; totalLines: number; lines: string[]; popovers: Record<string, ProvenanceInspectorPopover>;
}

type RuntimeResolver = WorkspaceRuntime | ((workspaceId?: string) => WorkspaceRuntime);
const toResolver = (r: RuntimeResolver): ((workspaceId?: string) => WorkspaceRuntime) => (typeof r === 'function' ? r : () => r);

/** Creates the live or stubbed hardware telemetry sampler for the control plane. */
export async function createHardwareSampler(options: {
  enableLiveHardware?: boolean;
  sampleHardware?: () => Promise<HardwareDashboardPayload>;
}): Promise<() => Promise<HardwareDashboardPayload>> {
  if (options.sampleHardware) return options.sampleHardware;
  let gpuProbe: GpuProbe | undefined, localRuntimeProbe: LocalRuntimeProbe | undefined;
  if (options.enableLiveHardware !== false) {
    try {
      const mod = await import('../../../../../packages/hardware-guard/src/live-probes.ts') as Record<string, unknown>;
      if (typeof mod.createLiveNvidiaSmiProbe === 'function') gpuProbe = (mod.createLiveNvidiaSmiProbe as () => GpuProbe)();
      if (typeof mod.createLiveOllamaPsProbe === 'function') localRuntimeProbe = (mod.createLiveOllamaPsProbe as () => LocalRuntimeProbe)();
    } catch { /* Optional live-probes fallback to OS CPU/RAM polling. */ }
  }
  const poller = new HardwarePoller({ gpuProbe, localRuntimeProbe });
  return async () => buildHardwareDashboardViewModel(await poller.sampleOnce(), poller.getLatestLocalModels());
}

/** Builds the `finops:getSummary` IPC handler combining active workspace, global, and impromptu usage. */
export function createFinOpsSummaryHandler(
  runtimeOrGetter: RuntimeResolver,
  globalRegistry: GlobalRegistryService,
  getOpenRuntimes?: () => WorkspaceRuntime[],
): (params: { dateDay: string; dateMonth: string; timeframe?: FinOpsTimeframe; scope?: 'workspace' | 'all'; workspaceId?: string }) => Promise<FinOpsDashboardPayload> {
  const getRuntime = toResolver(runtimeOrGetter);
  return async ({ dateDay, dateMonth, timeframe, scope, workspaceId }) => {
    const runtime = getRuntime(workspaceId);
    const activeUsageRows = runtime.hasWorkspace ? runtime.usageRepo.listUsageByProject(runtime.projectId) : [];
    const nodeTitlesById = runtime.hasWorkspace
      ? Object.fromEntries(runtime.dagRepo.getWorkspaceGraph(runtime.projectId, true).nodes.map((n) => [n.id, n.title]))
      : {};
    const openWsList = (getOpenRuntimes?.() ?? []).filter((r) => r.hasWorkspace).map((r) => ({
      projectId: r.projectId, workspaceDir: r.workspaceDir, usageRows: r.usageRepo.listUsageByProject(r.projectId),
    }));
    const projectUsageGroups = collectRegisteredProjectUsage(
      runtime.hasWorkspace ? { projectId: runtime.projectId, workspaceDir: runtime.workspaceDir, usageRows: activeUsageRows } : null,
      globalRegistry.listWorkspaces(true).active,
      openWsList,
    );
    const effectiveScope: 'workspace' | 'all' = !runtime.hasWorkspace || scope === 'all' ? 'all' : 'workspace';
    const usageRows = effectiveScope === 'all' ? projectUsageGroups.flatMap((g) => g.usageRows) : activeUsageRows;
    const summary = buildFinOpsDashboardViewModel({
      keys: globalRegistry.vault.keysRepo.listKeys(),
      usageRows,
      provenanceSpans: runtime.hasWorkspace ? runtime.provRepo.listProjectSpans(runtime.projectId) : [],
      dateDay, dateMonth, timeframe,
      impromptuUsageRows: globalRegistry.impromptu.listUsage(),
      projectUsageGroups,
      nodeTitlesById,
      customPricingCatalog: globalRegistry.settings.getGlobalSettings().customPricingCatalog,
    });
    return { ...summary, scope: effectiveScope };
  };
}

/** Builds the `hardware:unloadLocalModel` IPC handler targeting the configured Ollama runtime URL. */
export function createUnloadLocalModelHandler(runtimeOrGetter: RuntimeResolver): (modelId: string, workspaceId?: string) => Promise<boolean> {
  const getRuntime = toResolver(runtimeOrGetter);
  return async (modelId, workspaceId) => {
    const base = getRuntime(workspaceId).workspaceService.getSettings().localRuntimeUrls.ollama.replace(/\/$/, '');
    try {
      const res = await fetch(`${base}/api/generate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId, keep_alive: 0 }), signal: AbortSignal.timeout(1500),
      });
      return res.ok;
    } catch { return false; }
  };
}

/** Builds `getProvenanceTreemap` and `getProvenanceBlame` control-plane telemetry helpers. */
export function createProvenanceHandlers(runtimeOrGetter: RuntimeResolver): {
  getProvenanceTreemap: (workspaceId?: string) => RepositoryProvenanceTreemap;
  getProvenanceBlame: (filePath?: string, workspaceId?: string) => ProvenanceBlamePayload;
} {
  const getRuntime = toResolver(runtimeOrGetter);
  const checkFileOnDisk = (runtime: WorkspaceRuntime, relPath: string): boolean => {
    try {
      const folders = runtime.workspaceSettingsStore.getSettings().folders;
      const { abs } = resolveScopedReadPath(runtime.workspaceDir, relPath, folders);
      return existsSync(abs) && statSync(abs).isFile();
    } catch { return false; }
  };

  return {
    getProvenanceTreemap: (workspaceId) => {
      const runtime = getRuntime(workspaceId);
      if (!runtime.hasWorkspace) return buildRepositoryProvenanceTreemap([]);
      const spans = runtime.provRepo.listProjectSpans(runtime.projectId);
      return runtime.isDemoSeeded
        ? buildRepositoryProvenanceTreemap(spans)
        : buildRepositoryProvenanceTreemap(spans, { workspaceDir: runtime.workspaceDir, fileExists: (p) => checkFileOnDisk(runtime, p) });
    },
    getProvenanceBlame: (filePath, workspaceId) => {
      const runtime = getRuntime(workspaceId);
      if (!runtime.hasWorkspace) {
        return { ...buildMonacoBlameGutter({ filePath: '(no workspace)', totalLines: 1, spans: [], adrTitlesById: {} }), availableFiles: [], totalLines: 1, lines: ['// No active project workspace open.'], popovers: {} };
      }
      const spans = runtime.provRepo.listProjectSpans(runtime.projectId).filter((s) => s.status === 'DIRTY' || s.status === 'COMMITTED');
      const allTracked = Array.from(new Set(spans.map((s) => s.filePath))).sort();
      const availableFiles = runtime.isDemoSeeded ? allTracked : allTracked.filter((f) => checkFileOnDisk(runtime, f));
      const target = filePath?.trim() ? filePath.trim() : (availableFiles[0] ?? runtime.workspaceService.searchFiles('', 1)[0] ?? '');
      const fallbackTotal = Math.max(1, ...spans.filter((s) => s.filePath === target).map((s) => s.endLine + 4));
      const folders = runtime.workspaceSettingsStore.getSettings().folders;
      const { lines, resolvedTotalLines } = target
        ? readWorkspaceFileLines(runtime.workspaceDir, target, fallbackTotal, spans, runtime.isDemoSeeded, { folders })
        : { lines: ['// No files available in workspace.'], resolvedTotalLines: 1 };
      const totalLines = Math.max(resolvedTotalLines, 1);
      const adrTitlesById = Object.fromEntries(runtime.scanner.readMemoryAndDeadEnds().architectureNodes.map((n) => [n.slug ?? n.id, n.title]));
      const model = buildMonacoBlameGutter({ filePath: target || '(no file)', totalLines, spans, adrTitlesById, lines });
      const popovers: Record<string, ProvenanceInspectorPopover> = {};
      for (const dec of model.decorations) { const pop = dec.spanId ? model.inspectLine(dec.startLine) : null; if (pop) popovers[pop.spanId] = pop; }
      return { ...model, availableFiles, totalLines, lines, popovers };
    },
  };
}
