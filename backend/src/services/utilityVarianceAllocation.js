'use strict';

/**
 * Charges locatives, étape 3/5 : la répartition d'un écart entre les locataires.
 *
 * Fonction PURE, sans base ni horloge, pour la même raison que `distributeLossShares` de l'ancien
 * cycle : c'est le seul endroit où de l'argent se crée ou se perd par arrondi, et une erreur ici ne
 * se voit qu'au bout de plusieurs mois, en quelques francs qui manquent. Isolée, elle se teste
 * exhaustivement.
 *
 * Garantie : la somme des parts vaut EXACTEMENT `variance`. Jamais un franc de moins (qui
 * retomberait silencieusement sur le propriétaire alors que le réglage dit « locataires »), jamais
 * un franc de plus.
 */

/**
 * @param {{ key: string|number, consumptionAmount: number }[]} rows
 *   Les locataires facturables du mois : un bail actif ET une facture vivante à augmenter. Un relevé
 *   à consommation nulle n'a pas de facture (voir `utilityMeterCycle.recordReading`), il n'est donc
 *   pas ici — en parts égales non plus : on ne peut pas poser une part sur une facture inexistante.
 * @param {number} variance Montant à répartir, strictement positif (un surplus se reporte, il ne se
 *   répartit pas).
 * @param {'prorata'|'parts_egales'} split
 * @returns {Map<string|number, number>} part par `key`, de somme exactement `variance`.
 */
function allocateVariance(rows, variance, split) {
  if (!Array.isArray(rows) || rows.length === 0) return new Map();
  if (!Number.isFinite(variance) || variance <= 0) return new Map();

  const total = rows.reduce((sum, r) => sum + r.consumptionAmount, 0);
  // Prorata de rien : toutes les factures du mois sont à zéro. Le prorata n'a alors aucun sens
  // mathématique (division par zéro) et laisser tomber l'écart sur le propriétaire contredirait le
  // réglage choisi — on bascule en parts égales, le seul partage défendable dans ce cas.
  const mode = split === 'parts_egales' || total <= 0 ? 'parts_egales' : 'prorata';

  const shares = new Map();
  let distributed = 0;
  if (mode === 'parts_egales') {
    // `floor` et non `round` : en arrondissant au plus près, la somme peut DÉPASSER l'écart, et le
    // résidu à corriger serait négatif — une part pourrait alors devenir négative sur un petit
    // écart. En arrondissant par défaut, le résidu est toujours positif.
    const base = Math.floor(variance / rows.length);
    for (const r of rows) {
      shares.set(r.key, base);
      distributed += base;
    }
  } else {
    for (const r of rows) {
      const share = Math.round(variance * (r.consumptionAmount / total));
      shares.set(r.key, share);
      distributed += share;
    }
  }

  const residual = variance - distributed;
  if (residual !== 0) {
    // Le résidu va à la plus grosse consommation : c'est celle sur laquelle quelques francs pèsent
    // le moins, et le choix reste déterministe (à consommations égales, la première ligne) — deux
    // calculs du même mois donnent toujours le même résultat.
    const target = rows.reduce((a, b) => (b.consumptionAmount > a.consumptionAmount ? b : a));
    shares.set(target.key, shares.get(target.key) + residual);
  }
  return shares;
}

module.exports = { allocateVariance };
