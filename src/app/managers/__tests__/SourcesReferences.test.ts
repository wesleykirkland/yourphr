/**
 * The reference pass (yourphr#280): after a sync, the Practitioners, Organizations and Locations the
 * stored records point at are read by id and stored, since providers serve them by id, not by
 * patient. Synthetic records only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Binary, Resource } from '@medplum/fhirtypes';
import { Engine } from '../../../framework/Engine.js';
import { ApiContext } from '../../../framework/ApiContext.js';
import { RecordsManager } from '../RecordsManager.js';
import { JobsManager } from '../../../framework/managers/JobsManager.js';
import { SourcesManager, probeUrl, type NewSource } from '../SourcesManager.js';
import { FakeRecordsProvider } from '../../providers/__tests__/FakeRecordsProvider.js';
import { FakeJobsProvider } from '../../../framework/providers/__tests__/FakeJobsProvider.js';
import { FakeSourcesProvider } from '../../providers/__tests__/FakeSourcesProvider.js';
import { BaseSourceClientProvider, type AuthorizationResult, type AuthorizationStart, type FetchReport, type RefreshedTokens } from '../../providers/BaseSourceClientProvider.js';
import type { ConnectedSource } from '../../providers/BaseSourcesProvider.js';
import type { RecordsWriter } from '../../providers/BaseRecordsProvider.js';
import { FhirHttpError } from '../../../sources/index.js';
import { ConfigurationManager } from '../../../framework/ConfigurationManager.js';
import { PolicyManager } from '../../../framework/managers/PolicyManager.js';
import { FakeConfigProvider } from '../../../framework/providers/__tests__/FakeConfigProvider.js';

const NOW = 1_000_000;

/** Serves one Encounter naming a doctor, a place and an organization, and those records by id. */
class ReferenceClient extends BaseSourceClientProvider {
  readonly name = 'references';
  override readonly readsReferences: boolean;
  constructor(reads = true) { super(); this.readsReferences = reads; }
  reads: string[] = [];
  /** By "Type/id": what a read returns; absent = 404. */
  served = new Map<string, Resource>([
    ['Practitioner/pr-1', { resourceType: 'Practitioner', id: 'pr-1', name: [{ text: 'Dr. Synthetic' }] } as Resource],
    ['Location/loc-1', { resourceType: 'Location', id: 'loc-1', name: 'Synthetic Clinic', managingOrganization: { reference: 'Organization/org-2' } } as Resource],
    ['Organization/org-1', { resourceType: 'Organization', id: 'org-1', name: 'Synthetic Health' } as Resource],
    ['Organization/org-2', { resourceType: 'Organization', id: 'org-2', name: 'Synthetic Clinic Group' } as Resource],
  ]);
  async beginAuthorization(): Promise<AuthorizationStart> { throw new Error('not in this spec'); }
  async completeAuthorization(): Promise<AuthorizationResult> { throw new Error('not in this spec'); }
  async refresh(source: ConnectedSource, now: number): Promise<RefreshedTokens> {
    return { accessToken: 'fresh', refreshToken: 'rotated', expiresAt: now + 3600, tokenUrl: source.tokenUrl, scope: '' };
  }
  async readCapability(): Promise<{ reason: string }> { return { reason: 'none in this spec' }; }
  async fetchEverything(): Promise<FetchReport> { throw new Error('not in this spec'); }
  async fetchDocument(): Promise<Binary> { throw new Error('not in this spec'); }
  async fetchPages(_source: ConnectedSource, resourceType: string, _token: string, writer: RecordsWriter): Promise<FetchReport> {
    if (resourceType !== 'Encounter') return { received: 0, created: 0, updated: 0, pages: 1 };
    await writer.upsert({
      resourceType: 'Encounter', id: 'enc-1', status: 'finished', class: { code: 'AMB' },
      participant: [{ individual: { reference: 'Practitioner/pr-1' } }, { individual: { reference: 'Practitioner/gone' } }],
      location: [{ location: { reference: 'Location/loc-1' } }],
      serviceProvider: { reference: 'https://fhir.example.org/r4/Organization/org-1' },
    } as Resource);
    return { received: 1, created: 1, updated: 0, pages: 1 };
  }
  refuseToken = false;
  probes: string[] = [];
  override async probe(_source: ConnectedSource, _token: string, url: string, accept = 'application/fhir+json'): Promise<{ status: number; contentType: string; body: Buffer }> {
    this.probes.push(url.replace('https://fhir.example.org/r4/', ''));
    this.accepts.push(accept);
    const body = url.includes('Binary/') ? Buffer.from([0x89, 0x50, 0x4e, 0x47]) : Buffer.from(JSON.stringify({ resourceType: 'Bundle', total: 0, entry: [] }));
    return { status: 200, contentType: url.includes('Binary/') ? 'image/png' : 'application/fhir+json', body };
  }
  accepts: string[] = [];
  override async readReferenced(_source: ConnectedSource, _token: string, writer: RecordsWriter, type: string, id: string): Promise<FetchReport> {
    this.reads.push(`${type}/${id}`);
    if (this.refuseToken) throw new FhirHttpError(401, 'HTTP 401');
    const r = this.served.get(`${type}/${id}`);
    if (!r) throw new FhirHttpError(404, `HTTP 404 fetching ${type}/${id}`);
    const outcome = await writer.upsert(r);
    return { received: 1, created: outcome === 'created' ? 1 : 0, updated: outcome === 'updated' ? 1 : 0, pages: 1 };
  }
}

let recordsProvider: FakeRecordsProvider;
let client: ReferenceClient;
let sources: SourcesManager;
let jobs: JobsManager;
let alice: ApiContext;

const newSource = (over: Partial<NewSource> = {}): NewSource => ({
  userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://fhir.example.org/r4', tokenUrl: 'https://fhir.example.org/token', clientId: 'cid',
  patient: 'p-1', resourceTypes: ['Encounter'], accessToken: 'tok', refreshToken: 'ref', expiresAt: NOW + 100_000, platformType: 'ehr', environment: 'sandbox', ...over,
});

async function boot(options: Partial<ConstructorParameters<typeof SourcesManager>[3]> = {}, reads = true): Promise<void> {
  const engine = new Engine();
  recordsProvider = new FakeRecordsProvider();
  client = new ReferenceClient(reads);
  const sourcesProvider = new FakeSourcesProvider();
  const records = new RecordsManager(engine, recordsProvider);
  jobs = new JobsManager(engine, new FakeJobsProvider((id) => sourcesProvider.rows.get(id)?.userId));
  sources = new SourcesManager(engine, sourcesProvider, client, { maxPages: 5, ...options });
  engine.register('configuration', new ConfigurationManager(engine, new FakeConfigProvider(), { env: {} })).register('policy', new PolicyManager(engine));
  engine.register('records', records).register('jobs', jobs).register('sources', sources);
  await engine.initialize();
  alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
}

const held = async (type: string) => (await recordsProvider.list('alice', { resourceType: type })).map((r) => r.id).sort();

beforeEach(async () => { await boot(); });

describe('the reference pass (yourphr#280)', () => {
  it('reads the doctor, place and organizations a visit names, and what the place names in turn', async () => {
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(await held('Practitioner')).toEqual(['pr-1']);
    expect(await held('Location')).toEqual(['loc-1']);
    expect(await held('Organization')).toEqual(['org-1', 'org-2']); // org-2 from the Location (second round)
    expect((await recordsProvider.read('alice', 'Practitioner', 'pr-1'))?.sourceId).toBe('source-1');
    const job = (await jobs.latest(1))!;
    expect(job.outcome).toBe('success');
    expect(job.error).toContain('referenced records (doctors, places, organizations): 4 read, 1 refused or missing (Practitioner 404 x1; first: Practitioner/gone: HTTP 404 fetching Practitioner/gone)');
  });

  it('at debug, says what the grant covers and how each read went; at info, refusals by type and status', async () => {
    const info: string[] = [];
    const debug: string[] = [];
    await boot({ log: (l) => info.push(l), debug: (l) => debug.push(l) });
    await sources.add(alice, newSource());
    await (sources as unknown as { provider: FakeSourcesProvider }).provider.updateGrantedScopes(1, 'patient/Encounter.read patient/Practitioner.read patient/Location.read');
    await sources.syncNow(alice, 'source-1', NOW);
    expect(debug).toContainEqual(expect.stringMatching(/granted scopes "patient\/Encounter.read patient\/Practitioner.read patient\/Location.read"; reading Practitioner, Location; not granted, skipped: PractitionerRole, Organization/));
    expect(debug).toContainEqual(expect.stringMatching(/round 1: Practitioner\/pr-1 read \(named by Encounter\/enc-1\)/));
    expect(debug).toContainEqual(expect.stringMatching(/round 1: Practitioner\/gone refused \(named by Encounter\/enc-1\): HTTP 404 fetching Practitioner\/gone/));
    expect(debug).toContainEqual(expect.stringMatching(/2 read, 1 refused, 0 answered empty, 0 already held, 0 remembered as unreadable, 2 of types not granted, 0 over budget/));
    expect(info).toContainEqual(expect.stringMatching(/referenced records: 1 refused or missing \(Practitioner 404 x1\), first: Practitioner\/gone/));
    debug.length = 0;
    await sources.syncNow(alice, 'source-1', NOW + 900);
    expect(debug).toContainEqual(expect.stringMatching(/1 remembered as unreadable from earlier syncs/));
  });

  it('at debug, a 404 is followed by other ways of asking, once per id family, and nothing they return is stored', async () => {
    const debug: string[] = [];
    await boot({ debug: (l) => debug.push(l), debugEnabled: () => true });
    client.served.delete('Practitioner/pr-1'); // two families, pr-# and gone: each probed once
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.probes.sort()).toEqual(['Practitioner?_id=gone', 'Practitioner?_id=pr-1']);
    expect(debug).toContainEqual(expect.stringMatching(/probe Practitioner\/pr-#: GET Practitioner\?_id=pr-1 -> 200 Bundle total=0 entries=0/));
    expect(await held('Practitioner')).toEqual([]);

    await boot({ debug: () => undefined, debugEnabled: () => false });
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.probes).toEqual([]); // not at info
  });

  it('a re-sync reads nothing it holds, and does not ask again for what was refused', async () => {
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    client.reads.length = 0;
    await sources.syncNow(alice, 'source-1', NOW + 900);
    expect(client.reads).toEqual([]);
  });

  it('stays within its budget and leaves the rest for the next sync', async () => {
    await boot({ maxReferencesPerSync: 2 });
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.reads).toHaveLength(2);
    // A refusal spends the budget too: one read, one 404, two left.
    expect((await jobs.latest(1))!.error).toMatch(/1 read, 1 refused or missing \(Practitioner 404 x1; first: [^)]*\), 2 left for the next sync/);
    await sources.syncNow(alice, 'source-1', NOW + 900); // the place and the organization
    await sources.syncNow(alice, 'source-1', NOW + 1800); // what the place names in turn
    expect(await held('Organization')).toEqual(['org-1', 'org-2']);
    expect(client.reads.filter((r) => r === 'Practitioner/gone')).toHaveLength(1); // refused once, not re-asked
  });

  it('never fails the sync: a refused token stops the pass with a note, and the visit is kept', async () => {
    await sources.add(alice, newSource());
    client.refuseToken = true;
    await sources.syncNow(alice, 'source-1', NOW);
    const job = (await jobs.latest(1))!;
    expect(job.outcome).toBe('success');
    expect(job.error).toContain('referenced records: the pass stopped');
    expect(await held('Encounter')).toEqual(['enc-1']);
  });

  it('reads only types the grant covers, and nothing for a client that cannot read by id', async () => {
    await sources.add(alice, newSource({ resourceTypes: ['Encounter'] }));
    await (sources as unknown as { provider: FakeSourcesProvider }).provider.updateGrantedScopes(1, 'patient/Encounter.read patient/Practitioner.read');
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.reads.sort()).toEqual(['Practitioner/gone', 'Practitioner/pr-1']);

    await boot({}, false);
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.reads).toEqual([]);
    expect((await jobs.latest(1))!.error ?? '').not.toContain('referenced records');
  });
});

describe('debug probes of a source (yourphr#280)', () => {
  const admin = (): ApiContext => alice;

  it('keep the token on the source\'s own FHIR server', () => {
    const base = 'https://fhir.example.org/r4';
    expect(probeUrl(base, 'DocumentReference?patient=p-1&_count=5')).toBe(`${base}/DocumentReference?patient=p-1&_count=5`);
    expect(probeUrl(`${base}/`, `${base}/Binary/b-1`)).toBe(`${base}/Binary/b-1`);
    expect(probeUrl(base, 'https://evil.example.org/r4/Binary/b-1')).toBeUndefined();
    expect(probeUrl(base, 'https://fhir.example.org/r4x/Binary/b-1')).toBeUndefined();
    expect(probeUrl(base, '/r4/Binary/b-1')).toBeUndefined();
    expect(probeUrl(base, 'Binary/../../token')).toBeUndefined();
    expect(probeUrl(base, '')).toBeUndefined();
  });

  it('are off unless configured, and only for the source\'s owner', async () => {
    await sources.add(alice, newSource());
    await expect(sources.debugProbe(alice, 'source-1', 'metadata', '', NOW)).rejects.toThrow(/source probes are off/);
    await boot({ debugProbes: () => true });
    await sources.add(alice, newSource());
    const bob = ApiContext.from({ username: 'bob', role: 'admin' }, (sources as unknown as { engine: Engine }).engine);
    expect(await sources.debugProbe(bob, 'source-1', 'metadata', '', NOW)).toBeUndefined(); // not his source
    expect(await sources.debugDocuments(bob, 'source-1')).toBeUndefined();
  });

  it('answer with the provider\'s body, as text or base64, and refuse an expired token or another host', async () => {
    await boot({ debugProbes: () => true });
    await sources.add(alice, newSource());
    const json = await sources.debugProbe(admin(), 'source-1', 'DocumentReference?patient=p-1', '', NOW);
    expect(json).toMatchObject({ status: 200, content_type: 'application/fhir+json', body: expect.stringContaining('"Bundle"') });
    const png = await sources.debugProbe(admin(), 'source-1', 'Binary/b-1', 'image/png', NOW);
    expect(png).toMatchObject({ status: 200, content_type: 'image/png', bytes: 4, body_base64: 'iVBORw==' });
    expect(client.accepts).toEqual(['application/fhir+json', 'image/png']);
    await expect(sources.debugProbe(admin(), 'source-1', 'https://evil.example.org/x', '', NOW)).rejects.toThrow(/not a path or URL under/);
    await expect(sources.debugProbe(admin(), 'source-1', 'metadata', '', NOW + 200_000)).rejects.toThrow(/sync the source first/);
    expect(await sources.debugProbe(admin(), 'source-9', 'metadata', '', NOW)).toBeUndefined();
    expect(await sources.debugDocuments(admin(), 'source-1')).toEqual([]);
  });
});
