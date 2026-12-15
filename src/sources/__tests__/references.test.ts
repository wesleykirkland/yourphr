import { describe, expect, it } from 'vitest';
import { athenaPractice, grantsRead, idFamily, probePaths, referencedRecord, referencedRecords, summarizeProbe } from '../references.js';

const BASE = 'https://fhir.example.org/r4';

describe('referenced records (yourphr#280)', () => {
  it('reads relative references, and absolute ones only on this server', () => {
    expect(referencedRecord('Practitioner/pr-1', BASE)).toEqual({ type: 'Practitioner', id: 'pr-1' });
    expect(referencedRecord('Location/l.2/_history/3', BASE)).toEqual({ type: 'Location', id: 'l.2' });
    expect(referencedRecord(`${BASE}/Organization/o-1`, BASE)).toEqual({ type: 'Organization', id: 'o-1' });
    expect(referencedRecord(`${BASE.toUpperCase()}/Organization/o-1`, `${BASE}/`)).toEqual({ type: 'Organization', id: 'o-1' });
    expect(referencedRecord('https://other.example.org/r4/Practitioner/pr-1', BASE)).toBeUndefined();
    expect(referencedRecord('#pr-1', BASE)).toBeUndefined();
    expect(referencedRecord('urn:uuid:0b9a6f0e-3c1d-4e8a-9f2b-7d6c5b4a3210', BASE)).toBeUndefined();
    expect(referencedRecord('Patient/p-1', BASE)).toBeUndefined(); // not a type this reads
    expect(referencedRecord(42, BASE)).toBeUndefined();
  });

  it('finds every distinct target at any depth, once', () => {
    const encounter = {
      resourceType: 'Encounter',
      subject: { reference: 'Patient/p-1' },
      participant: [{ individual: { reference: 'Practitioner/pr-1' } }, { individual: { reference: 'Practitioner/pr-1' } }],
      location: [{ location: { reference: 'Location/loc-1', display: 'Clinic' } }],
      serviceProvider: { reference: `${BASE}/Organization/org-1` },
      contained: [{ resourceType: 'PractitionerRole', practitioner: { reference: 'Practitioner/pr-2' } }],
    };
    expect(referencedRecords(encounter, BASE).map((r) => `${r.type}/${r.id}`).sort())
      .toEqual(['Location/loc-1', 'Organization/org-1', 'Practitioner/pr-1', 'Practitioner/pr-2']);
  });

  it('reads the grant per type: the type, a wildcard, or v2 .rs; an unstated grant is not a no', () => {
    expect(grantsRead('patient/Practitioner.read openid', 'Practitioner')).toBe(true);
    expect(grantsRead('patient/*.read', 'Location')).toBe(true);
    expect(grantsRead('patient/Organization.rs', 'Organization')).toBe(true);
    expect(grantsRead('patient/Observation.read', 'Practitioner')).toBe(false);
    expect(grantsRead('', 'Practitioner')).toBe(true);
  });
});

describe('probing a refused reference (yourphr#280, debug only)', () => {
  it('asks by _id, and with athena\'s ah-practice when the ids carry a practice', () => {
    expect(probePaths('Practitioner', 'pr-1', undefined)).toEqual(['Practitioner?_id=pr-1']);
    const ah = 'ah-practice=Organization%2Fa-1.Practice-195900';
    expect(probePaths('Practitioner', 'a-195900.Provider-1', '195900')).toEqual([
      'Practitioner?_id=a-195900.Provider-1',
      `Practitioner?_id=a-195900.Provider-1&${ah}`,
      `Practitioner/a-195900.Provider-1?${ah}`,
      `Practitioner?${ah}&_count=5`,
    ]);
  });

  it('finds the practice in an athena id, not in the shared a-1 namespace', () => {
    expect(athenaPractice('a-195900.encounter-9')).toBe('195900');
    expect(athenaPractice('a-1.Practice-195900')).toBeUndefined();
    expect(athenaPractice('12345')).toBeUndefined();
  });

  it('groups ids by family, numbers taken out', () => {
    expect(idFamily('Practitioner', 'a-195900.Provider-26')).toBe('Practitioner/a-#.Provider-#');
    expect(idFamily('Practitioner', 'a-1.CP-99')).toBe('Practitioner/a-#.CP-#');
  });

  it('sums up a record, a bundle, an OperationOutcome and a body that is not JSON', () => {
    expect(summarizeProbe(200, JSON.stringify({ resourceType: 'Practitioner', id: 'p1', name: [{ given: ['Pat'], family: 'Synthetic' }] }))).toBe('200 Practitioner/p1 "Pat Synthetic"');
    expect(summarizeProbe(200, JSON.stringify({ resourceType: 'Bundle', total: 2, entry: [{ resource: { resourceType: 'Location', id: 'l1', name: 'Synthetic Clinic' } }, { resource: { resourceType: 'Location', id: 'l2' } }] }))).toBe('200 Bundle total=2 entries=2 first=Location/l1 "Synthetic Clinic"');
    expect(summarizeProbe(200, JSON.stringify({ resourceType: 'Bundle', entry: [] }))).toBe('200 Bundle total=? entries=0');
    expect(summarizeProbe(404, JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ code: 'not-found', details: { text: 'A resource with that id does not exist' } }] }))).toBe('404 OperationOutcome: not-found A resource with that id does not exist');
    expect(summarizeProbe(400, '<html>nope</html>')).toBe('400 <html>nope</html>');
  });
});
