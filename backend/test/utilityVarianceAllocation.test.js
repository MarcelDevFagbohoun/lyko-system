'use strict';

/**
 * Charges locatives, étape 3/5 : la répartition d'un écart entre locataires.
 *
 * Une seule invariante compte vraiment et elle est vérifiée partout ici : la somme des parts vaut
 * EXACTEMENT l'écart. Un franc perdu à l'arrondi, c'est un franc qui retombe en silence sur le
 * propriétaire alors que le réglage dit « locataires » — le genre d'erreur qui ne se voit qu'au bout
 * de six mois.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { allocateVariance } = require('../src/services/utilityVarianceAllocation');

const sum = (map) => [...map.values()].reduce((a, b) => a + b, 0);

test('prorata — chacun paie au poids de sa consommation', () => {
  const rows = [
    { key: 'a', consumptionAmount: 18000 },
    { key: 'b', consumptionAmount: 12000 },
  ];
  const shares = allocateVariance(rows, 5000, 'prorata');
  assert.equal(shares.get('a'), 3000);
  assert.equal(shares.get('b'), 2000);
  assert.equal(sum(shares), 5000);
});

test('parts égales — tout le monde la même chose', () => {
  const rows = [
    { key: 'a', consumptionAmount: 18000 },
    { key: 'b', consumptionAmount: 2000 },
  ];
  const shares = allocateVariance(rows, 5000, 'parts_egales');
  assert.equal(shares.get('a'), 2500);
  assert.equal(shares.get('b'), 2500);
  assert.equal(sum(shares), 5000);
});

test('résidu d’arrondi — jamais perdu, il va à la plus grosse consommation', () => {
  const rows = [
    { key: 'a', consumptionAmount: 1 },
    { key: 'b', consumptionAmount: 1 },
    { key: 'c', consumptionAmount: 2 },
  ];
  const shares = allocateVariance(rows, 100, 'parts_egales');
  assert.equal(sum(shares), 100, 'la somme retombe exactement sur l’écart');
  assert.equal(shares.get('c'), 34, 'le franc en trop va à la plus grosse consommation');
  assert.equal(shares.get('a'), 33);
  assert.equal(shares.get('b'), 33);
});

test('aucune part négative, même sur un écart plus petit que le nombre de locataires', () => {
  const rows = [
    { key: 'a', consumptionAmount: 100 },
    { key: 'b', consumptionAmount: 100 },
    { key: 'c', consumptionAmount: 100 },
  ];
  const shares = allocateVariance(rows, 2, 'parts_egales');
  assert.equal(sum(shares), 2);
  for (const value of shares.values()) assert.ok(value >= 0, `part négative : ${value}`);
});

test('prorata sans consommation — bascule en parts égales plutôt que de perdre l’écart', () => {
  const rows = [
    { key: 'a', consumptionAmount: 0 },
    { key: 'b', consumptionAmount: 0 },
  ];
  const shares = allocateVariance(rows, 1000, 'prorata');
  assert.equal(sum(shares), 1000, 'rien ne retombe sur le propriétaire par accident');
  assert.equal(shares.get('a'), 500);
  assert.equal(shares.get('b'), 500);
});

test('cas limites — rien à répartir, personne à qui répartir', () => {
  assert.equal(allocateVariance([], 5000, 'prorata').size, 0);
  assert.equal(allocateVariance([{ key: 'a', consumptionAmount: 10 }], 0, 'prorata').size, 0);
  assert.equal(allocateVariance([{ key: 'a', consumptionAmount: 10 }], -500, 'prorata').size, 0);
});

test('un seul locataire — il prend tout l’écart, au franc près', () => {
  for (const split of ['prorata', 'parts_egales']) {
    const shares = allocateVariance([{ key: 'a', consumptionAmount: 777 }], 1234, split);
    assert.equal(shares.get('a'), 1234, split);
  }
});

test('exhaustif — 20 000 cas aléatoires : la somme vaut toujours l’écart, aucune part négative', () => {
  let seed = 20261208;
  const rnd = (max) => {
    // Générateur déterministe : un échec doit être rejouable à l'identique.
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % max;
  };
  for (let i = 0; i < 20000; i += 1) {
    const count = 1 + rnd(6);
    const rows = Array.from({ length: count }, (_, k) => ({ key: k, consumptionAmount: rnd(50000) }));
    const variance = 1 + rnd(200000);
    const split = rnd(2) === 0 ? 'prorata' : 'parts_egales';
    const shares = allocateVariance(rows, variance, split);
    assert.equal(sum(shares), variance, `cas ${i} : ${split}, écart ${variance}, ${JSON.stringify(rows)}`);
    for (const value of shares.values()) {
      assert.ok(value >= 0, `cas ${i} : part négative ${value}`);
    }
  }
});
