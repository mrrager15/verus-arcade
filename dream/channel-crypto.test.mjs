/** Tests voor V1 (afgeleid van de proef): antwoord-sleutel en versleutelen naar een adres. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

import * as P from 'verus-typescript-primitives';

import { roundKeyFromSalt } from '../shared/round-key.mjs';

import { addressMatchesIvk, encryptToAddress, openToBytes, replyKeyFromSecret } from './channel-crypto.mjs';

const reply = replyKeyFromSecret('5a'.repeat(32));
const channelKey = replyKeyFromSecret('c3'.repeat(32));

test('antwoord-sleutel: vast per geheim, geldig adres, ander dan een ronde-sleutel', () => {
  const again = replyKeyFromSecret('5a'.repeat(32));
  assert.equal(again.address, reply.address);
  assert.equal(again.ivkHex, reply.ivkHex);
  assert.match(reply.address, /^zs1[02-9ac-hj-np-z]{75}$/);
  assert.equal(reply.ivk[31] & 0xf8, 0, 'ivk heeft 251 bits zoals een Sapling-ivk');
  assert.notEqual(reply.address, roundKeyFromSalt('5a'.repeat(32)).address, 'eigen personalisatie');
  assert.throws(() => replyKeyFromSecret('xyz'), { code: 'INVALID_SECRET' });
});

test('versleutelen naar een adres: de gedeelde lezer opent het, een andere sleutel niet', () => {
  const record = new TextEncoder().encode('{"proef":1}');
  const value = encryptToAddress(channelKey.address, record);
  const inner = value.i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv;
  assert.equal(inner.flags, 5, 'versleuteld + epk, geen ivk');
  assert.equal(inner.ivk, undefined);
  assert.deepEqual(openToBytes(value, channelKey.ivk), record);
  assert.throws(() => openToBytes(value, reply.ivk));
  assert.equal(addressMatchesIvk(channelKey.address, channelKey.ivk), true);
  assert.equal(addressMatchesIvk(channelKey.address, reply.ivk), false);
});

test('versleutelen geeft de SDK-vorm: DataDescriptor met flags 5 en exacte bytes', () => {
  const value = encryptToAddress(channelKey.address, randomBytes(40));
  const descriptor = P.DataDescriptor.fromJson(value.i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv);
  assert.equal(descriptor.hasEncryptedData(), true);
  assert.equal(descriptor.flags.toNumber(), 5);
  assert.equal(descriptor.flags.eq(descriptor.calcFlags()), true);
  assert.equal(descriptor.epk.length, 32);
});
