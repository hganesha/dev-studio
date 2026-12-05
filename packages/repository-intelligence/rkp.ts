import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { newId, nowIso } from "../common/canonical.ts";
import { ROOT, run } from "../common/fsutil.ts";
import type { ArtifactStore } from "../artifact-store/cas.ts";
import { RKP_DECISION_MODELS, RKP_LLM_TASKS, type RepositoryKnowledge, type RepositorySnapshot, type RkpModelOptions, type RkpOptions,
  type RkpScannerCatalog, type RkpScannerFinding, type RkpScannerRun, type RkpScannerRunIndex, type RkpSummary } from "../contracts/index.ts";

const bridge = resolve(ROOT, "packages/repository-intelligence/rkp_bridge.py");
const providerPrefixes = {
  jev: "RKP_JEV_", "microsoft-decision": "RKP_MSDECISION_",
  "cohere-rerank": "RKP_COHERE_RERANK_", "azure-openai": "RKP_AZURE_OPENAI_",
};
const inherited = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "SystemRoot"];

export function validateRkpOptions(value: unknown): RkpOptions | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => key !== "decisionModel" && key !== "llm")) {
    throw new Error("RKP options require an object with optional decisionModel and llm");
  }
  const { decisionModel, llm } = value as RkpOptions;
  if (decisionModel !== undefined && !RKP_DECISION_MODELS.includes(decisionModel) ||
      llm !== undefined && !RKP_LLM_TASKS.includes(llm)) throw new Error("unknown RKP model or LLM task");
  return { decisionModel, llm };
}

export function usesRkpModels(options?: RkpOptions) {
  return !!(options?.decisionModel || options?.llm);
}

type Output = Pick<RepositoryKnowledge, "commitSha" | "rkpHash" | "status" | "engineVersion" | "counts"> & { summary: RkpSummary };

export class RkpCompiler {
  private readonly python: string;
  private readonly engine: string;

  constructor(private dataDir: string, private artifacts: ArtifactStore, private environment: NodeJS.ProcessEnv = process.env) {
    this.engine = resolve(environment.DEVSTUDIO_RKP_ENGINE ?? resolve(ROOT, "../gh-model/repo-intelligence"));
    this.python = resolve(environment.DEVSTUDIO_RKP_PYTHON ?? resolve(this.engine, ".venv/bin/python"));
  }

  private environmentFor(options?: RkpOptions) {
    const allowed = (this.environment.RKP_ALLOW_PROVIDERS ?? "").split(",").map(value => value.trim());
    const requested = options === undefined ? RKP_DECISION_MODELS : [options.decisionModel, options.llm ? "azure-openai" as const : undefined];
    const providers = RKP_DECISION_MODELS.filter(provider => allowed.includes(provider) && requested.includes(provider));
    const prefixes = providers.map(provider => providerPrefixes[provider]);
    const names = [...inherited, ...(providers.length ? ["AZURE_CLIENT_ID", "AZURE_CONFIG_DIR"] : []),
      ...Object.keys(this.environment).filter(key => prefixes.some(prefix => key.startsWith(prefix))),
      ...(providers.includes("azure-openai") && (options === undefined || options.llm) ? ["RKP_LLM_DEPLOYMENT"] : [])];
    const env = Object.fromEntries(names.map(key => [key, this.environment[key]]));
    return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
      PYTHONPATH: this.engine, RKP_ALLOW_PROVIDERS: providers.join(",") };
  }

  private ready() { return existsSync(this.python) && existsSync(this.engine); }

  async models(): Promise<RkpModelOptions> {
    const empty: RkpModelOptions = { available: false, decisionModels: [], llmModel: null };
    if (!this.ready()) return empty;
    const result = await run(this.python, ["-B", bridge, "models"], { env: this.environmentFor(), timeoutMs: 10_000 });
    if (result.code) return empty;
    return { ...JSON.parse(result.stdout), available: true };
  }

  private catalog?: Promise<RkpScannerCatalog>;

  /** The engine's scanner list. It is fixed for the engine's lifetime, so a successful answer is kept; a failure is retried next time. */
  scanners(): Promise<RkpScannerCatalog> {
    this.catalog ??= this.loadScanners().then(catalog => {
      if (!catalog.available) this.catalog = undefined;
      return catalog;
    }, error => { this.catalog = undefined; throw error; });
    return this.catalog;
  }

  private async loadScanners(): Promise<RkpScannerCatalog> {
    if (this.ready()) {
      const result = await run(this.python, ["-B", bridge, "scanners"], { env: this.environmentFor({}), timeoutMs: 10_000 });
      if (!result.code) return { ...JSON.parse(result.stdout), available: true };
    }
    return { available: false, scanners: [] };
  }

  async compile(snapshot: RepositorySnapshot, options: RkpOptions): Promise<RepositoryKnowledge> {
    if (!this.ready()) throw new Error("RKP engine unavailable. Configure DEVSTUDIO_RKP_ENGINE and its Python environment.");
    if (!snapshot.sourcePath) throw new Error("RKP analysis requires a pinned source snapshot");
    const id = newId("RKP");
    const output = resolve(this.dataDir, "rkp", id);
    mkdirSync(output, { recursive: true, mode: 0o700 });
    try {
      const { sourcePath: source, commitSha: commit, repositoryId } = snapshot;
      const result = await run(this.python, ["-B", bridge, "compile"], {
        input: JSON.stringify({ output, source, commit, repositoryId, options }),
        env: this.environmentFor(options), timeoutMs: 300_000,
      });
      if (result.code) throw new Error(result.stderr.trim().split("\n").find(line => /^RKP |^Selected RKP /.test(line)) ?? "RKP compilation did not finish successfully");
      const { summary, ...report } = JSON.parse(result.stdout) as Output;
      if (report.commitSha !== commit) throw new Error("RKP result does not match the approved source snapshot");
      const manifest = readFileSync(resolve(output, ".rkp", "knowledge", "manifest.json"));
      const trace = resolve(output, "scanner-evidence.json");
      let scannersRef: string | undefined;
      if (existsSync(trace)) {
        const entries = JSON.parse(readFileSync(trace, "utf8")) as (Omit<RkpScannerRun, "observations"> & { findings: RkpScannerFinding[] })[];
        const index: RkpScannerRunIndex[] = entries.map(({ findings, ...metadata }) => ({
          scanner: { ...metadata, observations: findings.length },
          evidenceRef: this.artifacts.putJson(findings).uri,
        }));
        scannersRef = this.artifacts.putJson(index).uri;
        rmSync(trace);
      }
      rmSync(resolve(output, "compile-cache"), { recursive: true, force: true });
      return { ...report, id, repositoryId, snapshotId: snapshot.id, options, createdAt: nowIso(),
        summaryRef: this.artifacts.putJson(summary).uri, manifestRef: this.artifacts.put(manifest).uri, ...(scannersRef ? { scannersRef } : {}) };
    } catch (error) {
      rmSync(output, { recursive: true, force: true });
      throw error;
    }
  }
}
