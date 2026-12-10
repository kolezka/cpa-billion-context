import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importChunks } from './tree-fixture.mjs';

// Exercise the shipped SQLite writer, loader and verifier with no proxy or real sessions.
// Usage: node test/ref-floor-roundtrip.mjs <patched billion-context dist directory>
const dist = process.argv[2];
if (!dist) throw new Error('usage: ref-floor-roundtrip.mjs <dist directory>');
const dir = mkdtempSync(join(tmpdir(), 'bili-ref-floor-'));
let m;
try {
  Object.assign(process.env, { BILI_PERSIST: "0", HOME: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir });
  m = await importChunks(dist, {
    Z22UTLRN: ['SessionStore', 'createSession', 'reserveRefsThrough', 'buildRecord', 'recordToLegacyView'],
    GMQIBOHH: ['assignRefs'],
    '74GWUQYD': ['planForkAdoption', 'applyForkAdoption'],
    RHD2IKIY: ['UnifiedShadow', 'BatchedViewVerification'],
  });
  const shadow = m.UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: 'full' }, m.recordToLegacyView);
  assert.ok(shadow?.sync, 'SQLite store required');
  const session = m.createSession('fixture', { protocol: 'anthropic' });
  session.lastMessages = [{ id: 'user-1', role: 'user', text: 'first' }];
  session.metadata.generation = 'index';
  const refs = session.state.messageRefs;
  refs.byRaw['user-1'] = 'm00001';
  refs.byRef.m00001 = 'user-1';
  function save() {
    shadow.record(m.buildRecord(session, 'plain'), { lastMessages: session.lastMessages, lastMessagesFolded: false });
  }
  save();
  assert.deepEqual(shadow.viewFor(session.id).state.messageRefs, refs, 'ordinary refs must round-trip');
  assert.equal(m.reserveRefsThrough(session, 9), true);
  save();
  assert.deepEqual(shadow.viewFor(session.id).state.messageRefs, refs, 'a ref floor must reserve a number without becoming a message');
  for (let i = 0; i < 20; i++) save();
  assert.ok(shadow.stats.verifyOk >= 2, 'floor-only snapshot must pass the sampled verifier');
  const envelope = structuredClone(m.buildRecord(session, 'plain'));
  envelope.metadata = { ...envelope.metadata, generation: 'envelope' };
  const recovery = new m.SessionStore({ enabled: false, dir });
  recovery.enabled = true;
  recovery.shadow = shadow;
  recovery.loadEnvelope = () => ({ payload: envelope });
  shadow.driftedSessions.add(session.id);
  function checkRecovery(expected) {
    assert.equal(recovery.loadSync(session.id, session.meta).metadata.generation, expected);
    assert.equal(recovery.loadResidentFields(session.id, session.meta, { metadata: true }).metadata.generation, expected, 'lazy recovery must select the same generation as full recovery');
  }
  checkRecovery('envelope');
  shadow.driftedSessions.delete(session.id);
  // A real message can later occupy the reserved number. It must win in both directions.
  session.lastMessages.push({ id: 'user-2', role: 'user', text: 'second', ledgerSeq: 9 });
  session.state.messageRefs = m.assignRefs(session.lastMessages, { existing: refs }).map;
  assert.equal(session.state.messageRefs.byRef.m00009, 'user-2');
  for (let i = 0; i < 60; i++) save();
  assert.deepEqual(shadow.viewFor(session.id).state.messageRefs, session.state.messageRefs);
  assert.ok(shadow.stats.verifySamples >= 3);
  assert.equal(shadow.stats.verifyOk, shadow.stats.verifySamples, 'every sampled verification must complete successfully');
  assert.equal(shadow.stats.verifyDrift, 0);
  assert.equal(shadow.frozenEnvelopeIds.size, 0);
  shadow.driftedSessions.add(session.id);
  checkRecovery('index');
  shadow.driftedSessions.delete(session.id);
  function verify() {
    const db = shadow.sync, id = session.id;
    const want = { ...m.recordToLegacyView(m.buildRecord(session, 'plain')), lastMessages: session.lastMessages, lastMessagesFolded: false };
    const check = new m.BatchedViewVerification(want, db.getSessionRow(id), db.getRefs(id), db.getDeadRefs(id), db.getCcrEntries(id), db.getStateFields(id), db.getOrphanViews(id) ?? {});
    check.addBlocks(db.getBlocks(id, { limit: 32, offset: 0 }));
    check.addMessages(db.getMessages(id, { seqs: check.messageSeqs }));
    return check.finish();
  }
  assert.equal(verify().matches, true);
  for (const raw of ['user-1', 'bili:ref-floor', 'user-2']) {
    shadow.sync.db.exec('SAVEPOINT missing_ref');
    try {
      const lost = shadow.sync.db.prepare('DELETE FROM refs WHERE session_id=? AND raw_id=?').run(session.id, raw);
      assert.equal(Number(lost.changes), 1);
      const damaged = verify();
      assert.equal(damaged.matches, false, `missing ${raw} must fail verification`);
      assert.deepEqual(damaged.diagnostics.stateKeys, ['messageRefs']);
    } finally {
      shadow.sync.db.exec('ROLLBACK TO missing_ref; RELEASE missing_ref');
    }
  }
  const child = m.createSession('child', { protocol: 'anthropic' });
  const parent = m.createSession('parent', { protocol: 'anthropic' });
  for (const member of [parent, child]) {
    member.state.messageRefs.byRaw.shared = 'm00001';
    member.state.messageRefs.byRef.m00001 = 'shared';
    assert.equal(m.reserveRefsThrough(member, member === parent ? 9 : 4), true);
  }
  parent.state.blocks.push({ blockId: 'b1', directBlockIds: [], effectiveMessageIds: ['shared'], compressedTokens: 1 });
  const plan = m.planForkAdoption(parent, new Set(Object.keys(child.state.messageRefs.byRaw)), { seedAllRefs: true });
  assert.equal(plan.adoptedActive, 1);
  assert.deepEqual(plan.refs, { byRaw: { shared: 'm00001' }, byRef: { m00001: 'shared' } });
  m.applyForkAdoption(child, plan, parent);
  assert.deepEqual(child.state.messageRefs, { byRaw: { shared: 'm00001', 'bili:ref-floor': 'm00009' }, byRef: { m00001: 'shared' } }, 'fork adoption must not assign the allocation floor a reverse owner');
  console.log('PASS: SQLite ref-floor round-trip, collision, sampled saves, missing-row controls, fork adoption and full/lazy recovery');
} finally {
  m?.cleanup();
  rmSync(dir, { recursive: true, force: true });
}
