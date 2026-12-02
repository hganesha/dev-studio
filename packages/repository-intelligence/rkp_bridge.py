"""Compile pinned Studio snapshots with the gh-model library and publish a portable RKP."""
import json
import os
import sys
from collections import Counter, defaultdict
from pathlib import Path

from repo_intel.compile.pipeline import PublishGateError, stage_compile, stage_snapshot
from repo_intel.decisions.gateway import Gateway
from repo_intel.extractors import EXTRACTORS
from repo_intel.ingest import secrets
from repo_intel.knowledge import bundle, bundle_check
from repo_intel.knowledge.local_api import PLANES, Snapshot
from repo_intel.platforms import packs
from repo_intel.storage.store import ObjectStore
from repo_intel.workspace.settings import CompileSettings

DECISION_MODELS = ("jev", "microsoft-decision", "cohere-rerank", "azure-openai")
LLM_PROVIDER = "azure-openai"
EXPLORER_GROUPS = ("contracts", "data", "deployment", "jobs", "tests", "ai", "business")


def configured_gateway(providers):
    return Gateway.from_env(frozenset(providers))


def describe(model):
    return f"{model.provider}/{model.model}"


def catalog(allowed):
    gateway = configured_gateway(allowed)
    return {
        "decisionModels": [
            {"id": alias, "model": describe(gateway.aliases[alias])}
            for alias in DECISION_MODELS if alias in allowed and alias in gateway.aliases
        ],
        "llmModel": describe(gateway.llms["llm-default"])
        if LLM_PROVIDER in allowed and "llm-default" in gateway.llms else None,
    }


def scanners():
    pack_names = {extractor.id: pack.name for pack in packs().values() for extractor in pack.extractors}
    return {"scanners": [
        {"id": extractor.id, "version": extractor.version, "family": extractor.id.split(".", 1)[0],
         **({"platformPack": pack_names[extractor.id]} if extractor.id in pack_names else {})}
        for extractor in EXTRACTORS
    ]}


def select_models(options, allowed):
    decision = options.get("decisionModel")
    llm = options.get("llm")
    selected = set(filter(None, [decision, LLM_PROVIDER if llm else None]))
    if not selected <= allowed:
        raise ValueError("RKP model not approved on this controller")
    if not selected:
        return None, CompileSettings(), {}
    configured = configured_gateway(selected)
    aliases, llms, metadata = {}, {}, {}
    if decision:
        model = configured.aliases.get(decision)
        if model is None:
            raise ValueError("Selected RKP decision model is not configured")
        aliases["decision-default"] = model
        metadata["decision"] = describe(model)
    if llm:
        model = configured.llms.get("llm-default")
        if model is None:
            raise ValueError("Selected RKP LLM is not configured")
        llms["llm-default"] = model
        metadata["llm"] = describe(model)
    policy = CompileSettings(
        allowed_providers=tuple(sorted(selected)),
        default_model="decision-default" if decision else None,
        behavior_candidates=llm in ("behavior", "both"),
        business_rules=llm in ("business-rules", "both"),
    )
    return Gateway(aliases, frozenset(selected), llms), policy, metadata


def project(store, manifest, models, snapshot):
    repositories = snapshot.list_entities(["Repository"], None, 1)
    topology = repositories[0]["attributes"].get("topology") if repositories else None
    coverage = {}
    for row in store.get_json(manifest.coverage_ref):
        totals = coverage.setdefault(row["domain"], {"numerator": 0, "denominator": 0})
        for key in totals:
            totals[key] += row[key]
    decisions, abstentions = Counter(), Counter()
    for ref in store.get_json(manifest.ledger_entries_ref):
        item = store.get_json(ref["digest"])
        decisions[item["decision_method"]] += 1
        if item["abstained"]:
            abstentions[item["abstain_reason"] or "unknown"] += 1
    paths = {}
    path_manifest = store.get_json(store.index_get("path_manifests", manifest.source_tree_hash))
    for entry in path_manifest["entries"]:
        paths.setdefault(entry["blob_sha256"], []).append(entry["path"])

    def cite(evidence_ids):
        citations = []
        for evidence_id in evidence_ids:
            evidence = snapshot.evidence.get(evidence_id)
            if not evidence:
                continue
            for path in paths.get(evidence["blob_sha256"], [])[:2]:
                citation = {"path": path, "line": evidence["span"]["start_line"]}
                if citation not in citations:
                    citations.append(citation)
                    if len(citations) == 5:
                        return citations
        return citations

    components = []
    for row in snapshot.list_entities(["Component"], None, 100):
        attrs = row["attributes"]
        evidence_ids = sorted(
            row["evidence_ids"],
            key=lambda item: snapshot.evidence.get(item, {}).get("observation_kind") != "job_consumer",
        )[:10]
        components.append({
            "name": row["name"],
            "root": row["natural_key"].get("root", "."),
            "kind": attrs.get("component_kind", "unknown"),
            "status": attrs.get("kind_status", "unknown"),
            "language": attrs.get("primary_language"),
            "decisionId": attrs.get("decision_ref"),
            "evidenceIds": evidence_ids,
            "citations": cite(evidence_ids),
        })
    groups = {}
    counts = snapshot.count_by_kind()
    for group in EXPLORER_GROUPS:
        kinds = PLANES[group]
        # Keep contract documents visible even when routes alone fill the preview.
        if group == "contracts":
            rows = [item for kind in kinds for item in snapshot.list_entities([kind], None, 100 if kind == "Endpoint" else 50)]
        else:
            rows = snapshot.list_entities(kinds, None, 50)
        groups[group] = {
            "total": sum(counts.get(kind, 0) for kind in kinds),
            "items": [{"id": item["id"], "name": item["name"], "kind": item["kind"],
                       "citations": cite(item["evidence_ids"][:10])} for item in rows],
        }
    return {
        "models": models, "topology": topology, "kinds": counts,
        "coverage": coverage, "decisions": dict(decisions), "abstentions": dict(abstentions),
        "components": components, "groups": groups,
    }


def write_scanner_evidence(output, store, source, summaries, snapshot):
    if summaries is None:
        return  # older configured engine
    names = defaultdict(set)
    for entity_id in snapshot.entity_rows:
        row = snapshot.first(entity_id)
        for eid in row["evidence_ids"]:
            names[eid].add((row["kind"], row["name"]))

    scanners = {}
    for entry in store.get_json(source)["entries"]:
        summary = store.get_json(summaries[entry["path"]].digest)
        invocations = summary.get("scanner_invocations", [])
        if not invocations:
            continue
        blob = store.get_bytes("sha256:" + entry["blob_sha256"]) if any(run["observations"] for run in invocations) else b""
        for run in invocations:
            result = scanners.setdefault(run["id"], {
                "id": run["id"], "version": run["version"], "files": 0,
                "supersededFiles": 0, "supersededObservations": 0, "diagnostics": 0, "kinds": Counter(),
                "findings": [],
            })
            result["files"] += 1
            result["supersededFiles"] += run["superseded"]
            result["supersededObservations"] += run["superseded_observations"]
            result["diagnostics"] += run["diagnostics"]
            start = run["first_observation"]
            for observation in summary["observations"][start:start + run["observations"]]:
                evidence = observation["evidence"]
                kind = observation["kind"]
                label = None
                if kind == "entity":
                    candidate = observation["payload"]
                    kind = candidate["kind"]
                    if (kind, candidate["name"]) in names.get(evidence["id"], ()):
                        label = candidate["name"]
                span = evidence["span"]
                end = min(span["end_byte"], span["start_byte"] + 320)
                excerpt, masked = secrets.mask(blob, span["start_byte"], end, entry.get("secret_findings", []))
                result["kinds"][kind] += 1
                result["findings"].append({
                    "kind": kind, "path": entry["path"], "line": span["start_line"], "endLine": span["end_line"],
                    "evidenceId": evidence["id"], "excerpt": excerpt.decode("utf-8", "replace"),
                    "masked": masked, "truncated": end < span["end_byte"],
                    **({"label": label} if label else {}),
                })

    for result in scanners.values():
        result["findings"].sort(key=lambda row: (row["path"], row["line"], row["kind"], row.get("label", "")))
    (output / "scanner-evidence.json").write_text(json.dumps([scanners[key] for key in sorted(scanners)]), encoding="utf-8")


def compile_snapshot(request, allowed):
    output = Path(request["output"])
    gateway, policy, models = select_models(request["options"], allowed)
    store = ObjectStore(output / "compile-cache", bundle.TENANT)
    source = stage_snapshot(store, request["source"], request["commit"])
    result = stage_compile(store, request["repositoryId"], source, gateway=gateway, policy=policy)
    if result.manifest.status not in ("complete", "partial"):
        raise ValueError("RKP compiler rejected the snapshot")
    manifest = bundle.write_bundle(output, store, result.manifest, tier="full")
    loaded = bundle_check.load_bundle(bundle_check.directory_source(output / bundle.BUNDLE / "knowledge"))
    problems, _ = bundle_check.verify_bundle(loaded)
    if problems:
        raise ValueError(f"RKP bundle verification failed ({len(problems)} issues)")
    snapshot = Snapshot(store, result.manifest)
    write_scanner_evidence(output, store, source, getattr(result, "file_summaries", None), snapshot)
    return {
        "commitSha": manifest["commit_sha"], "rkpHash": manifest["rkp_hash"],
        "status": manifest["status"], "engineVersion": manifest["engine"]["version"],
        "counts": manifest["counts"], "summary": project(store, result.manifest, models, snapshot),
    }


def main():
    allowed = frozenset(os.environ.get("RKP_ALLOW_PROVIDERS", "").replace(" ", "").split(","))
    command = sys.argv[1]
    if command == "models":
        result = catalog(allowed)
    elif command == "scanners":
        result = scanners()
    else:
        result = compile_snapshot(json.load(sys.stdin), allowed)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except PublishGateError as error:
        print(f"RKP publish gate rejected the snapshot ({len(error.problems)} validation issues)", file=sys.stderr)
        sys.exit(1)
    except ValueError as error:
        # Do not echo provider output or repository contents into Studio logs.
        print(str(error) if str(error).startswith(("Selected RKP", "RKP model", "RKP compiler", "RKP bundle")) else "RKP setup or input is invalid", file=sys.stderr)
        sys.exit(1)
    except Exception as error:
        print(f"RKP engine failed ({type(error).__name__})", file=sys.stderr)
        sys.exit(1)
