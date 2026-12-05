/**
 * @fileoverview Lossless agent artifact persistence and paginated slicing service.
 */
import { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type {
  AgentArtifactKind, AgentArtifactRecord, SwarmRepository,
} from '../../../../../packages/storage/src/index.ts';

/** Read slice pagination options and result. */
export interface ArtifactSliceResult {
  ok: boolean;
  artifactId: string;
  kind: AgentArtifactKind;
  title: string;
  totalChars: number;
  offset: number;
  nextOffset: number | null;
  content: string;
  sha256: string;
}

export interface SaveArtifactInput {
  projectId: string;
  swarmId?: string | null;
  ownerAgentId: string;
  kind: AgentArtifactKind;
  title: string;
  content: string;
}

export interface ReadSliceOptions {
  offset?: number;
  limit?: number;
}

const DEFAULT_LIMIT = 4000;
const MIN_LIMIT = 1;
const MAX_LIMIT = 16000;

/** Manages DLP-scrubbed lossless artifact storage and windowed slicing for LLM turns. */
export class SwarmArtifactStore {
  readonly #swarmRepo: SwarmRepository;
  readonly #firewall: DlpSecretFirewall;

  constructor(swarmRepo: SwarmRepository, firewall?: DlpSecretFirewall) {
    this.#swarmRepo = swarmRepo;
    this.#firewall = firewall ?? new DlpSecretFirewall();
  }

  /** Persists a full artifact payload after DLP redaction. */
  save(input: SaveArtifactInput): AgentArtifactRecord {
    const scrubbed = this.#firewall.scrub(input.content).sanitizedText;
    return this.#swarmRepo.saveArtifact({
      projectId: input.projectId,
      swarmId: input.swarmId ?? null,
      ownerAgentId: input.ownerAgentId,
      kind: input.kind,
      title: input.title.trim(),
      content: scrubbed,
    });
  }

  /** Reads a paginated character window from a stored artifact. */
  readSlice(artifactId: string, opts?: ReadSliceOptions): ArtifactSliceResult {
    const artifact = this.#swarmRepo.getArtifact(artifactId);
    if (!artifact) {
      return {
        ok: false,
        artifactId,
        kind: 'output',
        title: '',
        totalChars: 0,
        offset: 0,
        nextOffset: null,
        content: '',
        sha256: '',
      };
    }

    const totalChars = artifact.content.length;
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const rawLimit = Math.floor(opts?.limit ?? DEFAULT_LIMIT);
    const limit = Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, rawLimit));

    const rawSlice = artifact.content.slice(offset, offset + limit);
    const content = this.#firewall.scrub(rawSlice).sanitizedText;
    const nextOffset = offset + rawSlice.length < totalChars ? offset + rawSlice.length : null;

    return {
      ok: true,
      artifactId,
      kind: artifact.kind,
      title: artifact.title,
      totalChars,
      offset,
      nextOffset,
      content,
      sha256: artifact.sha256,
    };
  }

  /** Retrieves the latest output artifact for a given agent in paginated slices. */
  readLatestAgentOutput(
    projectId: string,
    ownerAgentId: string,
    opts?: ReadSliceOptions,
  ): ArtifactSliceResult {
    const artifacts = this.#swarmRepo.listArtifacts({
      projectId,
      ownerAgentId,
      kind: 'output',
    });
    if (artifacts.length === 0) {
      return {
        ok: false,
        artifactId: '',
        kind: 'output',
        title: '',
        totalChars: 0,
        offset: 0,
        nextOffset: null,
        content: '',
        sha256: '',
      };
    }
    return this.readSlice(artifacts[0].id, opts);
  }
}
