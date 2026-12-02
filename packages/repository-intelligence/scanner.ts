import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, basename, dirname } from "node:path";
import YAML from "yaml";
import type { DependencyFact, FactClassification, RequiredFor, RepositoryProfile, FactConflict, GitTopology } from "../contracts/index.ts";
import { satisfies, normalizeConstraint } from "../common/semver.ts";
import { sha256, nowIso } from "../common/canonical.ts";
import { inspectGit } from "./git.ts";
import { resolveStrategy } from "./strategy.ts";

const IGNORE = new Set(["node_modules", ".git", "target", "dist", "build", ".venv", "venv", "__pycache__", ".gradle", ".idea", "bin", "obj", ".next", "vendor", ".devstudio-data"]);
const MAX_FILES = 5000;

export function walk(root: string, maxDepth = 6): string[] {
  const out: string[] = [];
  const rec = (dir: string, depth: number) => {
    if (depth > maxDepth || out.length > MAX_FILES) return;
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries.sort()) {
      if (IGNORE.has(e)) continue;
      const p = join(dir, e);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) rec(p, depth + 1);
      else out.push(relative(root, p).split("\\").join("/"));
    }
  };
  rec(root, 0);
  return out;
}

function lineOf(text: string, needle: string | RegExp): [number, number] | undefined {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (typeof needle === "string" ? lines[i].includes(needle) : needle.test(lines[i])) return [i + 1, i + 1];
  }
  return undefined;
}

/** Repository environment scanner (§9). Deterministic parsers first; inference is labelled as such. */
export async function scanRepository(repositoryId: string, root: string): Promise<RepositoryProfile> {
  const git = await inspectGit(root);
  const commitSha = git.head ?? `tree:${sha256(walk(root).join("\n")).slice(0, 12)}`;
  const files = walk(root);
  const facts: DependencyFact[] = [];
  const languages = new Set<string>(), frameworks = new Set<string>(), buildSystems = new Set<string>(), packageManagers = new Set<string>();
  const modules: RepositoryProfile["modules"] = [], services: RepositoryProfile["services"] = [], ciSystems = new Set<string>();
  const agentInstructions: string[] = [];
  let seq = 0;

  const fact = (capability: string, path: string, opts: { v?: string; cls?: FactClassification; for?: RequiredFor; text?: string; needle?: string | RegExp; confidence?: number; note?: string; os?: string } = {}) => {
    facts.push({
      id: `F-${String(++seq).padStart(3, "0")}`,
      capability,
      versionConstraint: normalizeConstraint(opts.v),
      source: { repositoryId, commitSha, path, lineRange: opts.text && opts.needle ? lineOf(opts.text, opts.needle) : undefined },
      classification: opts.cls ?? "declared",
      requiredFor: opts.for ?? "build",
      confidence: opts.cls === "inferred" ? opts.confidence ?? 0.6 : undefined,
      conditions: opts.os ? [{ os: opts.os }] : undefined,
      note: opts.note,
    });
  };
  const read = (f: string) => { try { return readFileSync(join(root, f), "utf8"); } catch { return ""; } };

  for (const f of files) {
    const name = basename(f), dir = dirname(f) === "." ? "" : dirname(f);
    const text = () => read(f);

    // ── JavaScript ──
    if (name === "package.json") {
      const t = text(); let pkg: any = {}; try { pkg = JSON.parse(t); } catch { continue; }
      languages.add("JavaScript"); modules.push({ path: dir || ".", kind: "npm", name: pkg.name ?? (dir || "root") });
      const deps = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, string>;
      if (pkg.engines?.node) fact("runtime.node", f, { v: pkg.engines.node, text: t, needle: '"node"' });
      if (pkg.packageManager) { const [pm, ver] = String(pkg.packageManager).split("@"); packageManagers.add(pm); fact(`package.${pm}`, f, { v: ver?.split("+")[0], text: t, needle: "packageManager", for: "build" }); }
      if (deps.typescript) languages.add("TypeScript");
      if (deps.react) frameworks.add("React");
      if (deps.next) frameworks.add("Next.js");
      if (deps.vue) frameworks.add("Vue");
      if (deps["@angular/core"]) frameworks.add("Angular");
      if (deps.express || deps.fastify) frameworks.add(deps.express ? "Express" : "Fastify");
      if (deps.vite) buildSystems.add("Vite");
      if (deps["@playwright/test"] || deps.playwright) fact("testing.playwright", f, { v: deps["@playwright/test"] ?? deps.playwright, for: "test", text: t, needle: "playwright" });
      if (deps.puppeteer) fact("browser.chromium", f, { for: "test", text: t, needle: "puppeteer" });
      if (deps.jest || deps.vitest) frameworks.add(deps.jest ? "Jest" : "Vitest");
      if (deps.pg || deps.postgres) fact("database.postgresql", f, { cls: "inferred", for: "test", text: t, needle: /"pg"|"postgres"/, note: "PostgreSQL client library present" });
      if (deps.redis || deps.ioredis) fact("cache.redis", f, { cls: "inferred", for: "test", text: t, needle: /redis/, note: "Redis client library present" });
      if (deps.sharp) fact("library.libvips", f, { cls: "inferred", for: "build", note: "sharp native module" });
      if (deps["fluent-ffmpeg"]) fact("media.transcode", f, { cls: "inferred", for: "test", note: "fluent-ffmpeg requires FFmpeg binary" });
    }
    if (name === ".nvmrc" || name === ".node-version") fact("runtime.node", f, { v: text().trim(), text: text(), needle: /./ });
    if (name === "pnpm-lock.yaml") { packageManagers.add("pnpm"); fact("package.pnpm", f, { cls: "observed" }); }
    if (name === "yarn.lock") { packageManagers.add("yarn"); fact("package.yarn", f, { cls: "observed" }); }
    if (name === "package-lock.json") { packageManagers.add("npm"); fact("package.npm", f, { cls: "observed" }); }
    if (name === "bun.lockb" || name === "bun.lock") { packageManagers.add("bun"); fact("runtime.bun", f, { cls: "observed" }); }

    // ── Python ──
    if (name === "pyproject.toml") {
      const t = text(); languages.add("Python"); modules.push({ path: dir || ".", kind: "python", name: t.match(/^name\s*=\s*"([^"]+)"/m)?.[1] ?? (dir || "root") });
      const rp = t.match(/requires-python\s*=\s*"([^"]+)"/); if (rp) fact("runtime.python", f, { v: rp[1], text: t, needle: "requires-python" });
      const pp = t.match(/^python\s*=\s*"([^"]+)"/m); if (pp) fact("runtime.python", f, { v: pp[1].replace("^", "^"), text: t, needle: /^python\s*=/ });
      if (t.includes("[tool.poetry")) { packageManagers.add("poetry"); fact("package.poetry", f, { text: t, needle: "[tool.poetry" }); }
      if (/pytest/.test(t)) fact("testing.pytest", f, { for: "test", text: t, needle: "pytest" });
      if (/psycopg|asyncpg|sqlalchemy/i.test(t)) fact("database.postgresql", f, { cls: "inferred", for: "test", text: t, needle: /psycopg|asyncpg|sqlalchemy/i, note: "Database driver present" });
      if (/fastapi/i.test(t)) frameworks.add("FastAPI");
      if (/django/i.test(t)) frameworks.add("Django");
    }
    if (name === "requirements.txt") { languages.add("Python"); packageManagers.add("pip"); fact("package.pip", f, { cls: "observed" }); if (/pytest/.test(text())) fact("testing.pytest", f, { for: "test", text: text(), needle: "pytest" }); }
    if (name === "uv.lock") { packageManagers.add("uv"); fact("package.uv", f, { cls: "observed" }); }
    if (name === "poetry.lock") { packageManagers.add("poetry"); fact("package.poetry", f, { cls: "observed" }); }
    if (name === ".python-version") fact("runtime.python", f, { v: text().trim() });

    // ── Java ──
    if (name === "pom.xml") {
      const t = text(); languages.add("Java"); buildSystems.add("Maven"); modules.push({ path: dir || ".", kind: "maven", name: t.match(/<artifactId>([^<]+)<\/artifactId>/)?.[1] ?? (dir || "root") });
      fact("build.maven", f, { text: t, needle: "<project" });
      const jv = t.match(/<(maven\.compiler\.release|java\.version|maven\.compiler\.source)>([^<]+)</);
      if (jv) fact("runtime.java", f, { v: jv[2], text: t, needle: jv[1] });
      if (/spring-boot/.test(t)) frameworks.add("Spring Boot");
      if (/junit/.test(t)) fact("testing.junit", f, { for: "test", text: t, needle: "junit" });
      if (/<artifactId>postgresql<\/artifactId>/.test(t)) fact("database.postgresql", f, { cls: "inferred", for: "test", text: t, needle: "<artifactId>postgresql", note: "JDBC driver present" });
      if (/testcontainers/.test(t)) fact("container.runtime", f, { cls: "inferred", for: "test", text: t, needle: "testcontainers", note: "Testcontainers requires a container runtime" });
      if (/spring-boot-starter-data-redis/.test(t)) fact("cache.redis", f, { cls: "inferred", for: "test", text: t, needle: "redis" });
    }
    if (/^build\.gradle(\.kts)?$/.test(name)) {
      const t = text(); languages.add(name.endsWith("kts") ? "Kotlin" : "Java"); buildSystems.add("Gradle"); modules.push({ path: dir || ".", kind: "gradle", name: dir || "root" });
      fact("build.gradle", f, { text: t, needle: /plugins|apply/ });
      const tc = t.match(/JavaLanguageVersion\.of\((\d+)\)/) ?? t.match(/sourceCompatibility\s*=\s*['"]?(?:JavaVersion\.VERSION_)?(\d+)/);
      if (tc) fact("runtime.java", f, { v: tc[1], text: t, needle: tc[0] });
    }

    // ── .NET ──
    if (name === "global.json") { const t = text(); try { const g = JSON.parse(t); if (g.sdk?.version) fact("runtime.dotnet", f, { v: g.sdk.version.split(".").slice(0, 1).join("."), text: t, needle: "version" }); } catch { /* */ } }
    if (name.endsWith(".csproj")) {
      const t = text(); languages.add("C#"); buildSystems.add("MSBuild"); modules.push({ path: dir || ".", kind: "dotnet", name: name.replace(".csproj", "") });
      const tf = t.match(/<TargetFrameworks?>([^<]+)</)?.[1] ?? "";
      const m = tf.match(/net(\d+)\.(\d+)/);
      if (m) fact("runtime.dotnet", f, { v: m[1], text: t, needle: "TargetFramework" });
      else if (/net4\d+|v4\.\d/.test(tf + t)) fact("runtime.dotnet-framework", f, { v: "4.8", text: t, needle: /TargetFramework/, os: "windows", note: "Legacy .NET Framework requires Windows" });
    }

    // ── Go / Rust / Swift / C++ / Ruby / PHP ──
    if (name === "go.mod") { const t = text(); languages.add("Go"); modules.push({ path: dir || ".", kind: "go", name: t.match(/^module\s+(\S+)/m)?.[1] ?? "go" }); const g = t.match(/^go\s+([\d.]+)/m); if (g) fact("runtime.go", f, { v: `>=${g[1]}`, text: t, needle: /^go\s/ }); }
    if (name === "Cargo.toml") { const t = text(); languages.add("Rust"); buildSystems.add("Cargo"); modules.push({ path: dir || ".", kind: "cargo", name: t.match(/^name\s*=\s*"([^"]+)"/m)?.[1] ?? "crate" }); const r = t.match(/rust-version\s*=\s*"([^"]+)"/); fact("runtime.rust", f, { v: r ? `>=${r[1]}` : undefined, text: t, needle: r ? "rust-version" : "[package]" }); }
    if (name === "rust-toolchain" || name === "rust-toolchain.toml") { const t = text(); const c = t.match(/channel\s*=\s*"([^"]+)"/)?.[1] ?? t.trim(); if (/^\d/.test(c)) fact("runtime.rust", f, { v: c }); }
    if (name === "Package.swift") { const t = text(); languages.add("Swift"); modules.push({ path: dir || ".", kind: "swiftpm", name: "swift" }); const v = t.match(/swift-tools-version:\s*([\d.]+)/); fact("runtime.swift", f, { v: v ? `>=${v[1]}` : undefined, text: t, needle: "swift-tools-version", os: "darwin" }); if (/\.iOS\(|UIKit|SwiftUI/.test(t)) fact("build.xcode", f, { cls: "inferred", note: "Apple platform targets", os: "darwin" }); }
    if (name.endsWith(".xcodeproj") || f.includes(".xcodeproj/")) { if (name === "project.pbxproj") fact("build.xcode", f, { os: "darwin" }); }
    if (name === "CMakeLists.txt") { const t = text(); languages.add("C++"); buildSystems.add("CMake"); const v = t.match(/cmake_minimum_required\s*\(\s*VERSION\s+([\d.]+)/i); fact("build.cmake", f, { v: v ? `>=${v[1]}` : undefined, text: t, needle: /cmake_minimum_required/i }); fact("toolchain.cxx", f, { cls: "inferred", note: "CMake project requires a C/C++ compiler" }); }
    if (name === "Makefile" && !files.includes("CMakeLists.txt")) { buildSystems.add("Make"); fact("build.make", f); }
    if (name === "conanfile.txt" || name === "conanfile.py") fact("package.conan", f);
    if (name === "vcpkg.json") fact("package.vcpkg", f);
    if (name === "Gemfile") { const t = text(); languages.add("Ruby"); const v = t.match(/^ruby\s+['"]([^'"]+)['"]/m); fact("runtime.ruby", f, { v: v?.[1], text: t, needle: /^ruby\s/ }); }
    if (name === "composer.json") { const t = text(); languages.add("PHP"); try { const c = JSON.parse(t); fact("runtime.php", f, { v: c.require?.php, text: t, needle: '"php"' }); } catch { /* */ } }

    // ── Containers ──
    if (/^Dockerfile(\..+)?$/.test(name) || name.endsWith(".Dockerfile")) {
      const t = text();
      for (const m of t.matchAll(/^FROM\s+(?:--platform=\S+\s+)?([^\s:]+)(?::([^\s@]+))?/gim)) {
        const img = m[1].split("/").pop()!, tag = m[2] ?? "";
        const ver = tag.match(/^(\d+(?:\.\d+)?)/)?.[1];
        const map: Record<string, string> = { node: "runtime.node", python: "runtime.python", "eclipse-temurin": "runtime.java", openjdk: "runtime.java", maven: "build.maven", golang: "runtime.go", rust: "runtime.rust", "dotnet/sdk": "runtime.dotnet", sdk: "runtime.dotnet", ruby: "runtime.ruby", php: "runtime.php" };
        if (map[img]) fact(map[img], f, { v: ver, cls: "observed", for: "deployment", text: t, needle: m[0] });
      }
    }
    if (/^(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(name)) {
      try {
        const doc = YAML.parse(text()) ?? {};
        for (const [svc, def] of Object.entries<any>(doc.services ?? {})) {
          const image = def?.image as string | undefined; services.push({ name: svc, image, source: f });
          if (!image) continue;
          const [img, tag] = image.split(":"); const ver = tag?.match(/^(\d+(?:\.\d+)?)/)?.[1]; const base = img.split("/").pop()!;
          const map: Record<string, string> = { postgres: "database.postgresql", redis: "cache.redis", mysql: "database.mysql", mongo: "database.mongodb", "cp-kafka": "broker.kafka", kafka: "broker.kafka", rabbitmq: "broker.rabbitmq", mssql: "database.sqlserver", "mssql-server": "database.sqlserver" };
          if (map[base]) fact(map[base], f, { v: ver, cls: "observed", for: "development", text: text(), needle: image });
        }
      } catch { /* malformed compose */ }
    }
    if (f.startsWith(".devcontainer/") && name === "devcontainer.json") fact("environment.devcontainer", f, { cls: "observed", for: "development", note: "Existing repository environment (reuse strategy 2)" });

    // ── CI/CD ──
    if (f.startsWith(".github/workflows/") && /\.ya?ml$/.test(name)) {
      ciSystems.add("GitHub Actions"); const t = text();
      const nv = t.match(/node-version:\s*['"]?([\w.]+)/); if (nv) fact("runtime.node", f, { v: nv[1], cls: "observed", for: "build", text: t, needle: "node-version" });
      const jv = t.match(/java-version:\s*['"]?([\w.]+)/); if (jv) fact("runtime.java", f, { v: jv[1], cls: "observed", text: t, needle: "java-version" });
      const pv = t.match(/python-version:\s*['"]?([\w.]+)/); if (pv) fact("runtime.python", f, { v: pv[1], cls: "observed", text: t, needle: "python-version" });
    }
    if (name === "azure-pipelines.yml") ciSystems.add("Azure Pipelines");
    if (name === ".gitlab-ci.yml") ciSystems.add("GitLab CI");

    // ── Infrastructure / databases ──
    if (name.endsWith(".tf")) { if (!facts.some((x) => x.capability === "tool.terraform")) fact("tool.terraform", f, { for: "deployment" }); }
    if (name.endsWith(".bicep")) { if (!facts.some((x) => x.capability === "tool.bicep")) fact("tool.bicep", f, { for: "deployment" }); }
    if (name === "Chart.yaml") fact("tool.helm", f, { for: "deployment" });
    if (/(^|\/)(db\/migration|database\/migrations|migrations|flyway)\//.test(f) && /\.sql$/.test(name) && !facts.some((x) => x.capability === "database.postgresql" && x.source.path.endsWith(".sql"))) {
      const t = text(); const pg = /SERIAL|JSONB|BIGSERIAL|::/i.test(t);
      fact(pg ? "database.postgresql" : "database.sql", f, { cls: "inferred", for: "test", note: "SQL migrations present", confidence: pg ? 0.8 : 0.5 });
    }

    // ── Hardware ──
    if (/cuda|torch\.cuda|nvidia/i.test(name) || (name === "requirements.txt" && /torch|tensorflow-gpu|cupy/.test(text()))) fact("hardware.gpu", f, { cls: "inferred", for: "test", note: "GPU-oriented dependency" });

    // ── Agent instructions (REPO-008) ──
    if (["AGENTS.md", "CLAUDE.md", ".cursorrules", "opencode.json", "copilot-instructions.md"].includes(name) || /^\.(claude|codex|pi|opencode)\//.test(f)) agentInstructions.push(f);
    if (name === ".gitattributes" && /filter=lfs/.test(text())) fact("git.lfs", f, { cls: "observed" });
  }

  if (git.isGit) fact("git.local", ".git", { cls: "observed", for: "development" });
  if (git.submodules.length) fact("git.submodules", ".gitmodules", { cls: "observed" });

  const conflicts = detectFactConflicts(facts);
  const strategy = resolveStrategy(git, { files, modules, facts, readOnly: false });
  const profile: RepositoryProfile = {
    repositoryId, commitSha, scannedAt: nowIso(),
    languages: [...languages].sort(), frameworks: [...frameworks].sort(), buildSystems: [...buildSystems].sort(), packageManagers: [...packageManagers].sort(),
    modules, services, agentInstructions, ciSystems: [...ciSystems].sort(), facts, conflicts, git, strategy,
    summary: summarize([...languages], [...frameworks], modules.length, git),
  };
  return profile;
}

function summarize(langs: string[], fw: string[], modules: number, git: GitTopology) {
  if (git.empty && !langs.length) return "Empty repository — bootstrap required";
  const l = [...new Set([...fw, ...langs])].slice(0, 4).join(" / ") || "Unclassified";
  return `${l}${modules > 1 ? ` · monorepo (${modules} modules)` : ""}`;
}

/** Report contradictory declarations with provenance (§9.2). */
export function detectFactConflicts(facts: DependencyFact[]): FactConflict[] {
  const groups = new Map<string, DependencyFact[]>();
  for (const f of facts) if (f.versionConstraint && f.capability.startsWith("runtime.")) (groups.get(f.capability) ?? groups.set(f.capability, []).get(f.capability)!).push(f);
  const out: FactConflict[] = [];
  for (const [cap, fs] of groups) {
    const constraints = fs.map((f) => f.versionConstraint!);
    const candidates = new Set<string>();
    for (let maj = 0; maj <= 40; maj++) for (const min of [0, 1, 2, 3, 4, 5, 6, 8, 10, 11, 12, 13]) candidates.add(`${maj}.${min}.0`);
    for (const c of constraints) for (const m of c.matchAll(/(\d+(?:\.\d+){0,2})/g)) candidates.add(m[1].split(".").concat(["0", "0"]).slice(0, 3).join("."));
    const ok = [...candidates].some((v) => constraints.every((c) => satisfies(v, c)));
    if (!ok) out.push({
      capability: cap,
      facts: fs.map((f) => ({ constraint: f.versionConstraint, path: f.source.path, classification: f.classification })),
      resolutionOptions: ["Prefer declared manifest over observed CI configuration", "Approve an explicit override", "Split into separate environments per module"],
    });
  }
  return out;
}

export function exists(root: string, p: string) { return existsSync(join(root, p)); }
