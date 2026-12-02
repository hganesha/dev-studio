import type { RehearsalInventory, RehearsalInventoryRecord } from "../contracts/index.ts";
import { canonicalize } from "../common/canonical.ts";

function indexRecords(value: unknown, description: string): Map<string, RehearsalInventoryRecord> {
  if (!Array.isArray(value)) throw new Error(`${description} must be a JSON array of records`);
  const records = new Map<string, RehearsalInventoryRecord>();
  for (const row of value) {
    const id: unknown = row?.id;
    if (!row || typeof row !== "object" || Array.isArray(row) || typeof id !== "string" || !id.trim()) {
      throw new Error(`${description} requires a nonempty string id on every record`);
    }
    if (records.has(id)) throw new Error(`${description} has duplicate record id ${JSON.stringify(id)}`);
    records.set(id, row as RehearsalInventoryRecord);
  }
  return records;
}

export function validateRehearsalInventory(value: unknown): RehearsalInventory {
  const inventory = value as Partial<RehearsalInventory> | null;
  if (!inventory || typeof inventory.name !== "string" || !inventory.name.trim()) {
    throw new Error("expected inventory requires a name");
  }
  if (!indexRecords(inventory.records, "expected inventory").size) {
    throw new Error("expected inventory requires at least one record");
  }
  return { name: inventory.name, records: inventory.records! };
}

export function compareRehearsalInventory(inventory: RehearsalInventory, probes: { phase: string; records: unknown }[]) {
  const expected = indexRecords(inventory.records, "expected inventory");
  return probes.map(({ phase, records }) => {
    const observed = indexRecords(records, `${phase} probe`);
    const missing = [...expected.keys()].filter(id => !observed.has(id)).sort();
    const unexpected = [...observed.keys()].filter(id => !expected.has(id)).sort();
    const changed = [...expected.keys()].filter(id => observed.has(id) &&
      canonicalize(expected.get(id)) !== canonicalize(observed.get(id))).sort();
    return { phase, observed: observed.size, missing, unexpected, changed };
  });
}
