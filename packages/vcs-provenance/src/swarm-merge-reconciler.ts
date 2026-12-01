/**
 * @fileoverview Swarm 3-Way Trial-Merge Reconciler and Shared Contract Lock
 * enforcement for parallel multi-agent execution (F-09, ADR D12).
 */

import { createHash } from 'node:crypto';
import type { SwarmContractLock, TrialMergeBranchInput, TrialMergeReport } from './vcs-types.ts';

interface LineEditHunk {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
  nodeId: string;
  mergedNodeIds: string[];
}

const sha256 = (content: string): string => createHash('sha256').update(content, 'utf8').digest('hex');
const splitLines = (content: string): string[] => (content.length === 0 ? [] : content.split(/\r?\n/));

function extractEditHunks(baseLines: string[], branchLines: string[], nodeId: string): LineEditHunk[] {
  let prefix = 0;
  const minLen = Math.min(baseLines.length, branchLines.length);
  while (prefix < minLen && baseLines[prefix] === branchLines[prefix]) prefix++;
  let baseTail = baseLines.length;
  let branchTail = branchLines.length;
  while (baseTail > prefix && branchTail > prefix && baseLines[baseTail - 1] === branchLines[branchTail - 1]) {
    baseTail--;
    branchTail--;
  }

  const [a, b] = [baseLines.slice(prefix, baseTail), branchLines.slice(prefix, branchTail)];
  const [m, n] = [a.length, b.length];
  if (m * n > 250_000) return [{ baseStart: prefix, baseEnd: baseTail, replacement: b, nodeId, mergedNodeIds: [nodeId] }];
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const hunks: LineEditHunk[] = [];
  for (let i = 0, j = 0; i < m || j < n; ) {
    if (i < m && j < n && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    const startI = i;
    const startJ = j;
    while ((i < m || j < n) && !(i < m && j < n && a[i] === b[j])) {
      if (i < m && (j === n || dp[i + 1][j] >= dp[i][j + 1])) i++;
      else j++;
    }
    hunks.push({ baseStart: prefix + startI, baseEnd: prefix + i, replacement: b.slice(startJ, j), nodeId, mergedNodeIds: [nodeId] });
  }
  return hunks;
}

function hunksOverlap(a: LineEditHunk, b: LineEditHunk): boolean {
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) return a.baseStart === b.baseStart;
  if (a.baseStart === a.baseEnd) return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  if (b.baseStart === b.baseEnd) return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  return Math.max(a.baseStart, b.baseStart) < Math.min(a.baseEnd, b.baseEnd);
}

function sameHunkEffect(a: LineEditHunk, b: LineEditHunk): boolean {
  return (
    a.baseStart === b.baseStart &&
    a.baseEnd === b.baseEnd &&
    a.replacement.length === b.replacement.length &&
    a.replacement.every((line, idx) => line === b.replacement[idx])
  );
}

function mergeFileHunks(
  baseContent: string,
  branches: TrialMergeBranchInput[],
  filePath: string,
): { merged: string | null; conflictNodes: string[] } {
  const baseLines = splitLines(baseContent);
  const allHunks = branches.flatMap((b) => extractEditHunks(baseLines, splitLines(b.files[filePath]), b.nodeId));
  const conflictSet = new Set<string>();
  const uniqueHunks: LineEditHunk[] = [];

  for (const hunk of allHunks) {
    let duplicateTarget: LineEditHunk | null = null;
    for (const existing of uniqueHunks) {
      if (!hunksOverlap(hunk, existing)) continue;
      if (sameHunkEffect(hunk, existing)) duplicateTarget = existing;
      else {
        for (const id of existing.mergedNodeIds) conflictSet.add(id);
        for (const id of hunk.mergedNodeIds) conflictSet.add(id);
      }
    }
    if (duplicateTarget) {
      if (!duplicateTarget.mergedNodeIds.includes(hunk.nodeId)) duplicateTarget.mergedNodeIds.push(hunk.nodeId);
    } else uniqueHunks.push(hunk);
  }
  if (conflictSet.size > 0) return { merged: null, conflictNodes: [...conflictSet] };

  uniqueHunks.sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd);
  const out: string[] = [];
  let cursor = 0;
  for (const hunk of uniqueHunks) {
    out.push(...baseLines.slice(cursor, hunk.baseStart), ...hunk.replacement);
    cursor = hunk.baseEnd;
  }
  out.push(...baseLines.slice(cursor));
  return { merged: out.join('\n'), conflictNodes: [] };
}

/** Coordinates pre-swarm contract locking and 3-way trial-merge reconciliation across parallel branches. */
export class SwarmMergeReconciler {
  /** Computes SHA-256 digests for shared contract files before parallel branching. */
  public lockSharedContracts(scopeId: string, contractFiles: Record<string, string>): SwarmContractLock {
    const fileHashes: Record<string, string> = {};
    for (const [filePath, content] of Object.entries(contractFiles)) fileHashes[filePath] = sha256(content);
    return { scopeId, fileHashes, lockedAt: new Date().toISOString() };
  }

  /** Checks whether any file in `branchFiles` violates a locked contract digest. */
  public verifyContractIntegrity(lock: SwarmContractLock, branchFiles: Record<string, string>): { valid: boolean; violatedFiles: string[] } {
    const violatedFiles = Object.entries(lock.fileHashes)
      .filter(([p, hash]) => Object.hasOwn(branchFiles, p) && sha256(branchFiles[p]) !== hash)
      .map(([p]) => p);
    return { valid: violatedFiles.length === 0, violatedFiles };
  }

  /** Performs a 3-way trial merge across parallel branches and runs optional build verification. */
  public async performTrialMerge(params: {
    scopeId?: string;
    baseFiles: Record<string, string>;
    branches: TrialMergeBranchInput[];
    contractLock?: SwarmContractLock;
    verifyBuild?: (mergedFiles: Record<string, string>) => Promise<{ passed: boolean; errorOutput?: string }>;
  }): Promise<TrialMergeReport> {
    const conflicts: TrialMergeReport['conflicts'] = [];
    const violations = new Map<string, Set<string>>();

    if (params.contractLock) {
      for (const branch of params.branches) {
        for (const filePath of this.verifyContractIntegrity(params.contractLock, branch.files).violatedFiles) {
          const nodes = violations.get(filePath) ?? new Set<string>();
          nodes.add(branch.nodeId);
          violations.set(filePath, nodes);
        }
      }
      for (const [filePath, nodes] of violations.entries()) {
        conflicts.push({ filePath, reason: 'CONTRACT_LOCK_VIOLATION', involvedNodeIds: [...nodes] });
      }
    }

    const allPaths = new Set<string>([...Object.keys(params.baseFiles), ...params.branches.flatMap((b) => Object.keys(b.files))]);
    const mergedFiles: Record<string, string> = {};
    for (const filePath of allPaths) {
      const hasBase = Object.hasOwn(params.baseFiles, filePath);
      const baseContent = hasBase ? params.baseFiles[filePath] : '';
      if (violations.has(filePath)) {
        if (hasBase) mergedFiles[filePath] = baseContent;
        continue;
      }
      const modifying = params.branches.filter((b) => Object.hasOwn(b.files, filePath) && (!hasBase || b.files[filePath] !== baseContent));
      if (modifying.length === 0) {
        if (hasBase) mergedFiles[filePath] = baseContent;
      } else if (modifying.length === 1 || (!hasBase && new Set(modifying.map((b) => b.files[filePath])).size === 1)) {
        mergedFiles[filePath] = modifying[0].files[filePath];
      } else if (!hasBase) {
        conflicts.push({ filePath, reason: 'OVERLAPPING_EDIT', involvedNodeIds: modifying.map((b) => b.nodeId) });
      } else {
        const res = mergeFileHunks(baseContent, modifying, filePath);
        if (res.merged !== null) mergedFiles[filePath] = res.merged;
        else conflicts.push({ filePath, reason: 'OVERLAPPING_EDIT', involvedNodeIds: res.conflictNodes });
      }
    }

    const buildVerification = conflicts.length === 0 && params.verifyBuild ? await params.verifyBuild(mergedFiles) : undefined;
    if (conflicts.length === 0 && (buildVerification?.passed ?? true)) {
      return { clean: true, mergedFiles, conflicts, buildVerification };
    }

    const involvedNodeIds = [
      ...new Set(conflicts.length > 0 ? conflicts.flatMap((c) => c.involvedNodeIds) : params.branches.map((b) => b.nodeId)),
    ];
    return {
      clean: false,
      mergedFiles,
      conflicts,
      buildVerification,
      recommendedResolutionNode: {
        nodeType: 'MERGE_RESOLUTION',
        title: conflicts.length > 0 ? `Resolve ${conflicts.length} merge conflict(s) for ${params.scopeId}` : `Resolve build verification failure for ${params.scopeId}`,
        involvedNodeIds,
        conflictFiles: conflicts.map((c) => c.filePath),
      },
    };
  }
}
