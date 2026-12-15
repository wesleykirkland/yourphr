/**
 * The people, places and organizations a patient's records point at (yourphr#280).
 *
 * A provider names who saw the patient and where through references — `Encounter.participant` to a
 * Practitioner, `Encounter.location` to a Location, `serviceProvider` to an Organization,
 * `Procedure.performer`, `ServiceRequest.requester`, and so on — and serves those records by id,
 * not by patient. A per-type `?patient=` search therefore never brings them in (capability.ts drops
 * them as "served but not by patient"), and every record that points at one shows a bare id, or
 * whatever display the provider happened to put on the reference (athenahealth puts none).
 *
 * This finds those references in what a sync stored, so the sync can read each target by id. Only
 * references to THIS server count: a contained (`#id`), `urn:` or other server's reference is not
 * something the source's token can read.
 */

/** What is read by id after a sync. PractitionerRole carries the practitioner's organization and place. */
export const REFERENCED_TYPES = ['Practitioner', 'PractitionerRole', 'Organization', 'Location'] as const;
export type ReferencedType = (typeof REFERENCED_TYPES)[number];

export interface ReferencedRecord {
  type: ReferencedType;
  id: string;
}

const TYPES = new Set<string>(REFERENCED_TYPES);
// "Type/id", optionally "/_history/v" — FHIR ids are [A-Za-z0-9-.]{1,64}.
const RELATIVE = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9\-.]{1,64})(?:\/_history\/[^/]+)?$/;

/**
 * Where `reference` points on `fhirBaseUrl`'s server, when it is a type this reads. Relative
 * references are this server's by definition; an absolute one counts only under this base.
 */
export function referencedRecord(reference: unknown, fhirBaseUrl: string): ReferencedRecord | undefined {
  if (typeof reference !== 'string' || reference === '' || reference.startsWith('#') || reference.startsWith('urn:')) return undefined;
  let relative = reference;
  if (/^https?:\/\//i.test(reference)) {
    const base = fhirBaseUrl.replace(/\/+$/, '');
    if (base === '' || !reference.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return undefined;
    relative = reference.slice(base.length + 1);
  }
  const m = RELATIVE.exec(relative);
  if (!m || !TYPES.has(m[1]!)) return undefined;
  return { type: m[1] as ReferencedType, id: m[2]! };
}

/** Every reference in `resource` (at any depth) to a Practitioner, PractitionerRole, Organization or Location on this server. */
export function referencedRecords(resource: unknown, fhirBaseUrl: string): ReferencedRecord[] {
  const found = new Map<string, ReferencedRecord>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const target = referencedRecord(obj['reference'], fhirBaseUrl);
    if (target) found.set(`${target.type}/${target.id}`, target);
    for (const [key, value] of Object.entries(obj)) {
      // A contained resource's references are the container's, and still this server's.
      if (key !== 'reference') walk(value);
    }
  };
  walk(resource);
  return [...found.values()];
}

/**
 * Whether a grant lets the app read `type` — `patient/<type>.read`, a wildcard, or SMART v2's
 * `.rs`. '' (a server that never stated its grant) is not a no: the read is tried and a refusal says so.
 */
export function grantsRead(grantedScopes: string, type: string): boolean {
  if (grantedScopes.trim() === '') return true;
  const want = new RegExp(`^(patient|user|system)/(${type}|\\*)\\.(read|\\*|[cruds]*r[cruds]*)$`);
  return grantedScopes.split(/\s+/).some((scope) => want.test(scope));
}

/**
 * Debug only (yourphr#280): the other ways to ask for a referenced record a read by id was refused,
 * so one sync shows which one a provider answers. athenahealth writes ids like
 * `a-25546.Provider-1` into records yet 404s `Practitioner/a-25546.Provider-1`; its documented
 * `ah-practice` search parameter (Organization/a-1.Practice-<n>) is tried when the ids carry a
 * practice. `practice` is the practice of the record that named this one (a-1 is athena's shared
 * namespace, not a practice).
 */
export function probePaths(type: string, id: string, practice: string | undefined): string[] {
  const enc = encodeURIComponent(id);
  const paths = [`${type}?_id=${enc}`];
  if (practice) {
    const ah = `ah-practice=${encodeURIComponent(`Organization/a-1.Practice-${practice}`)}`;
    paths.push(`${type}?_id=${enc}&${ah}`, `${type}/${enc}?${ah}`, `${type}?${ah}&_count=5`);
  }
  return paths;
}

/** The athena practice an id belongs to (`a-25546.encounter-9` -> 25546); undefined for a-1 or other ids. */
export function athenaPractice(id: string): string | undefined {
  const m = /^a-(\d+)\./.exec(id);
  return m && m[1] !== '1' ? m[1] : undefined;
}

/** An id's family with its numbers taken out (`a-25546.Provider-26` -> `a-#.Provider-#`): one probe per family. */
export function idFamily(type: string, id: string): string {
  return `${type}/${id.replace(/\d+/g, '#')}`;
}

/** One line for a probe's answer: status, and what came back — count and first record, or the provider's words. */
export function summarizeProbe(status: number, body: string): string {
  let j: Record<string, unknown>;
  try { j = JSON.parse(body) as Record<string, unknown>; } catch { return `${status} ${body.replace(/\s+/g, ' ').slice(0, 200)}`; }
  const name = (r: Record<string, unknown> | undefined): string => {
    if (!r) return '';
    const n = r['name'];
    if (typeof n === 'string') return n;
    if (Array.isArray(n) && n[0] && typeof n[0] === 'object') {
      const h = n[0] as { text?: string; given?: string[]; family?: string };
      return h.text ?? [...(h.given ?? []), h.family ?? ''].join(' ').trim();
    }
    return '';
  };
  if (j['resourceType'] === 'OperationOutcome') {
    const issues = (j['issue'] as { code?: string; diagnostics?: string; details?: { text?: string } | string }[] | undefined) ?? [];
    return `${status} OperationOutcome: ${issues.map((i) => `${i.code ?? ''} ${i.diagnostics ?? (typeof i.details === 'string' ? i.details : i.details?.text) ?? ''}`.trim()).join('; ').slice(0, 240)}`;
  }
  if (j['resourceType'] === 'Bundle') {
    const entries = ((j['entry'] as { resource?: Record<string, unknown> }[] | undefined) ?? []).map((e) => e.resource).filter(Boolean) as Record<string, unknown>[];
    const first = entries[0];
    return `${status} Bundle total=${String(j['total'] ?? '?')} entries=${entries.length}${first ? ` first=${String(first['resourceType'])}/${String(first['id'])}${name(first) ? ` "${name(first)}"` : ''}` : ''}`;
  }
  return `${status} ${String(j['resourceType'])}/${String(j['id'])}${name(j) ? ` "${name(j)}"` : ''}`;
}
