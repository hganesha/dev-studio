import type { FastifyInstance, FastifyReply } from "fastify";
import type { Platform } from "./platform.ts";
import type { SkillBindingPolicy, SkillSpec } from "../../../packages/contracts/index.ts";
import { digestOf } from "../../../packages/common/canonical.ts";
import { BINDING_POLICIES, loadBundles, SKILL_DISCOVERY, type LoadedBundle } from "../../../packages/skills/index.ts";
import { reorderProfileSkills, suggestSkillProfile } from "../../../packages/skills/profile.ts"; // wave2-B4

/**
 * Skill catalog and binding-policy API (docs/workchunk-b-scope-and-skills.md B3.6). Reading needs any Studio identity when
 * access control is on; changing a step's binding policy needs an approver, and only before the plan is approved, since
 * the approved plan digest covers the policy.
 */
export function registerSkillRoutes(app: FastifyInstance, p: Platform) {
  const wrap = (fn: (req: any, reply: FastifyReply) => any) => async (req: any, reply: FastifyReply) => {
    try { return await fn(req, reply); }
    catch (e: any) { return reply.code(/^unknown /.test(e?.message ?? "") ? 404 : 400).send({ error: e?.message ?? String(e) }); }
  };

  /** One catalog entry: the canonical skill, its lock digest, and its bundle (or why the bundle did not load). */
  const entry = (skill: SkillSpec, bundles: Map<string, LoadedBundle>, problems: Map<string, string[]>) => {
    const loaded = skill.bundle ? bundles.get(skill.bundle) : undefined;
    const bundleProblems = skill.bundle && !loaded ? problems.get(skill.bundle) ?? ["no such bundle directory"]
      : loaded && loaded.bundle.skillId !== skill.id ? [`bundle ${loaded.bundle.id} belongs to ${loaded.bundle.skillId}`] : undefined;
    return { skill, digest: digestOf(skill), kind: skill.workflow ? "workflow" : "domain", bundle: loaded && !bundleProblems ? loaded.bundle : null,
      ...(bundleProblems && { bundleProblems }) };
  };

  app.get("/api/skills", wrap(async () => {
    const { bundles, problems } = loadBundles();
    const byId = new Map(problems.map(x => [x.id, x.problems]));
    const skills = p.registry.listSkills();
    const named = new Set(skills.flatMap(s => s.bundle ? [s.bundle] : []));
    return {
      skills: skills.map(skill => entry(skill, bundles, byId)),
      /** bundles no skill names, and bundles that failed to load and are not named either */
      unattachedBundles: [...bundles.values()].filter(b => !named.has(b.bundle.id)).map(b => b.bundle),
      problems: problems.filter(x => !named.has(x.id)),
      discovery: SKILL_DISCOVERY,
    };
  }));

  app.get("/api/skills/:id", wrap(async (req) => {
    const skill = p.registry.skill(req.params.id);
    if (!skill) throw new Error(`unknown skill ${req.params.id}`);
    const { bundles, problems } = loadBundles();
    const out = entry(skill, bundles, new Map(problems.map(x => [x.id, x.problems])));
    const skillMd = out.bundle ? bundles.get(out.bundle.id)!.snapshot.files.find(f => f.path === "SKILL.md") : undefined;
    return { ...out, skillMd: skillMd ? Buffer.from(skillMd.content, "base64").toString("utf8") : null };
  }));

  /** Change a locked skill's binding policy before approval. */
  app.post("/api/plans/:id/packages/:pkg/skills/:skill/binding-policy", wrap(async (req) => {
    const plan = p.store.state.plans[req.params.id];
    if (!plan) throw new Error("unknown plan");
    const wp = plan.packages.find(w => w.metadata.id === req.params.pkg);
    if (!wp) throw new Error("unknown step");
    const lock = wp.spec.skillLock?.find(e => e.id === req.params.skill);
    if (!lock) throw new Error(`unknown skill ${req.params.skill} in ${wp.metadata.id}`);
    if (!lock.bundleDigest) throw new Error(`${lock.id} has no bundle, so it always runs from the task brief`);
    if (plan.approved || plan.approvedDigest) throw new Error("The binding policy is chosen before the plan is approved. Make a new plan to change it.");
    const policy = req.body?.policy as SkillBindingPolicy;
    if (!BINDING_POLICIES.includes(policy)) throw new Error(`policy must be one of ${BINDING_POLICIES.join(", ")}`);
    const by = req.studioIdentity?.id ?? "studio-user";
    const before = lock.bindingPolicy ?? null;
    p.store.mutate(() => { lock.bindingPolicy = policy; });
    p.ledger.emitEvent({ eventType: "plan.package.skill_policy", initiativeId: plan.initiativeId, workPackageId: wp.metadata.id,
      actor: { type: "human", identity: by }, payload: { planId: plan.id, skill: lock.id, from: before, to: policy } });
    return { skill: lock.id, bindingPolicy: policy };
  }));

  // ───────── wave2-B4: project skill profiles ─────────

  /** A profile suggested from the scanner's facts for a project's repositories, or one repository of it (`?repositoryId=`). */
  app.get("/api/projects/:id/skill-profile/suggestion", wrap(async (req) => {
    const project = p.scope.project(req.params.id);
    const only = typeof req.query?.repositoryId === "string" ? req.query.repositoryId : undefined;
    if (only && !project.repositoryIds.includes(only)) throw new Error(`unknown repository ${only} in project ${project.name}`);
    const ids = only ? [only] : project.repositoryIds;
    const repositories = ids.flatMap(id => p.store.state.repositories[id] ? [{ id, name: p.store.state.repositories[id].name, profile: p.store.state.profiles[id] }] : []);
    return { ...suggestSkillProfile(repositories, id => p.registry.skill(id)), notScanned: repositories.filter(r => !r.profile).map(r => ({ id: r.id, name: r.name })) };
  }));

  /** Drop or reorder a step's profile skills before approval: `{ skills }` lists the profile skills to keep, in order. */
  app.post("/api/plans/:id/packages/:pkg/skill-profile", wrap(async (req) => {
    const plan = p.store.state.plans[req.params.id];
    if (!plan) throw new Error("unknown plan");
    const wp = plan.packages.find(w => w.metadata.id === req.params.pkg);
    if (!wp) throw new Error("unknown step");
    if (!wp.spec.profileSkills) throw new Error(`${wp.metadata.id} has no skills from a skill profile`);
    if (plan.approved || plan.approvedDigest) throw new Error("Profile skills are chosen before the plan is approved. Make a new plan to change them.");
    const before = wp.spec.profileSkills.map(o => o.skill);
    const copy = structuredClone(wp);
    const result = reorderProfileSkills(copy, req.body?.skills);
    p.store.mutate(() => { wp.spec.skills = copy.spec.skills; wp.spec.skillLock = copy.spec.skillLock; wp.spec.profileSkills = copy.spec.profileSkills; });
    const by = req.studioIdentity?.id ?? "studio-user";
    p.ledger.emitEvent({ eventType: "plan.package.skill_profile", initiativeId: plan.initiativeId, workPackageId: wp.metadata.id,
      actor: { type: "human", identity: by }, payload: { planId: plan.id, from: before, to: result.kept, dropped: result.dropped } });
    return { skills: wp.spec.skills, profileSkills: wp.spec.profileSkills, dropped: result.dropped };
  }));
}
