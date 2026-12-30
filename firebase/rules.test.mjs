import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import {
 doc, setDoc, getDoc, Timestamp, collection, deleteDoc, documentId,
 getDocsFromServer, limit, orderBy, query, startAfter, where,
} from 'firebase/firestore';
import { ref, uploadBytes, getBytes, listAll } from 'firebase/storage';
let env;
before(async () => {
 env = await initializeTestEnvironment({ projectId: 'demo-syncshot', firestore: { rules: await readFile(new URL('./firestore.rules', import.meta.url), 'utf8') }, storage: { rules: await readFile(new URL('./storage.rules', import.meta.url), 'utf8') } });
 await env.withSecurityRulesDisabled(async context => {
  for (const [uid, lifetime, offset] of [['paid',true,-10000], ['trial',false,3600000], ['expired',false,-10000]]) {
   await setDoc(doc(context.firestore(), 'entitlements', uid), { lifetime, trialExpiresAt: Timestamp.fromMillis(Date.now()+offset) });
   await setDoc(doc(context.firestore(), 'users', uid, 'screenshots', 'existing'), { name: 'private' });
  }
 });
});
after(async () => { await env?.cleanup(); });
test('paid and trial accounts can access their own library', async () => {
 for (const uid of ['paid','trial']) await assertSucceeds(getDoc(doc(env.authenticatedContext(uid).firestore(),'users',uid,'screenshots','existing')));
});
test('expired, unknown and anonymous accounts cannot read paid data', async () => {
 await assertFails(getDoc(doc(env.authenticatedContext('expired').firestore(),'users','expired','screenshots','existing')));
 await assertFails(getDoc(doc(env.authenticatedContext('unknown').firestore(),'users','unknown','screenshots','existing')));
 await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(),'users','paid','screenshots','existing')));
});
test('paid users cannot read another account or self-grant access', async () => {
 const db=env.authenticatedContext('paid').firestore();
 await assertFails(getDoc(doc(db,'users','trial','screenshots','existing')));
 await assertFails(setDoc(doc(db,'entitlements','paid'),{lifetime:true}));
 await assertFails(setDoc(doc(env.authenticatedContext('expired').firestore(),'entitlements','expired'),{lifetime:true}));
});
test('uploads require active access, correct account and image content type', async () => {
 const storage=env.authenticatedContext('paid').storage();
 await assertSucceeds(uploadBytes(ref(storage,'users/paid/screenshots/test/full.png'),new Uint8Array([1]),{contentType:'image/png'}));
 await assertFails(uploadBytes(ref(storage,'users/trial/screenshots/test/full.png'),new Uint8Array([1]),{contentType:'image/png'}));
 await assertFails(uploadBytes(ref(storage,'users/paid/screenshots/test/script.html'),new Uint8Array([1]),{contentType:'text/html'}));
 await assertFails(uploadBytes(ref(env.authenticatedContext('expired').storage(),'users/expired/screenshots/test/full.png'),new Uint8Array([1]),{contentType:'image/png'}));
});

test('only named release files permit public download', async () => {
 const paths = ['releases/android/SyncShot-Android-2.0.15-'+ 'ab'.repeat(32) +'.apk','releases/macos/SyncShot-macOS-0.2.29-Apple-Silicon.zip','releases/android/private.txt'];
 await env.withSecurityRulesDisabled(async context => {
   for (const path of paths) await uploadBytes(ref(context.storage(), path), new Uint8Array([42]));
 });
 const storage = env.unauthenticatedContext().storage();
 for (const path of paths.slice(0, 2)) {
   await assertSucceeds(getBytes(ref(storage, path)));
   await assertFails(uploadBytes(ref(env.authenticatedContext('paid').storage(), path), new Uint8Array([0])));
 }
 await assertFails(getBytes(ref(storage, paths[2])));
 await assertFails(listAll(ref(storage, 'releases/android')));
});

test('the Mac history cursor crosses tied timestamps and a deleted boundary under owner rules', async () => {
 const timestamp = new Timestamp(150, 123456);
 await env.withSecurityRulesDisabled(async context => {
  const fixtures = collection(context.firestore(), 'users', 'paid', 'screenshots');
  await Promise.all(['c', 'b', 'a'].map(id => setDoc(doc(fixtures, id), { createdAt: timestamp })));
  await setDoc(doc(fixtures, 'older'), { createdAt: new Timestamp(150, 122000) });
 });
 const owner = collection(env.authenticatedContext('paid').firestore(), 'users', 'paid', 'screenshots');
 const sort = [orderBy('createdAt', 'desc'), orderBy(documentId(), 'desc')];
 const first = await assertSucceeds(getDocsFromServer(query(owner, ...sort, limit(2))));
 assert.deepEqual(first.docs.map(item => item.id), ['c', 'b']);
 await assertSucceeds(deleteDoc(doc(owner, 'b')));
 const anchor = first.docs[1].get('createdAt');
 const second = await assertSucceeds(getDocsFromServer(query(owner, ...sort, startAfter(anchor, 'b'), limit(2))));
 assert.deepEqual(second.docs.map(item => item.id), ['a', 'older']);
 const visible = await assertSucceeds(getDocsFromServer(query(owner, where(documentId(), 'in', ['a', 'b']))));
 assert.deepEqual(visible.docs.map(item => item.id), ['a']);
 const other = collection(env.authenticatedContext('trial').firestore(), 'users', 'paid', 'screenshots');
 await assertFails(getDocsFromServer(query(other, ...sort, startAfter(anchor, 'b'), limit(2))));
});
