'use strict';

/**
 * Relevé MENSUEL d'un propriétaire — demande utilisateur du 2026-12-11 : « les sorties pour chaque
 * mois, ce qui reste, les dépenses, les versements, le total ».
 *
 * Jusqu'ici la fiche propriétaire n'affichait que des CUMULS depuis toujours (recette nette, déjà
 * reversé, détenu). Un propriétaire qui demande « et en novembre, il est sorti combien ? » n'avait
 * aucune réponse dans l'application ; il fallait reconstituer à la main depuis l'historique des
 * versements. Seul le carnet SONEB/SBEE était déjà mois par mois.
 *
 * Rien n'est recalculé ici : `buildOwnerCells` range DÉJÀ les flux par (propriétaire, Bien, mois).
 * Ce service regroupe ces cellules par mois et y raccroche les deux mouvements qui leur manquent —
 * les charges créditées au solde et les versements. Deux calculs parallèles qui divergeraient
 * seraient pires que pas de relevé du tout, d'où la réutilisation stricte du moteur existant.
 *
 * L'invariant qui vaut d'être tenu : le solde cumulé de la DERNIÈRE ligne doit être, au franc près,
 * le « Détenu actuellement » de `getEscrowBalances`. Un test le vérifie.
 */

const { pool } = require('../config/db');
const {
  loadOwnerFlows,
  loadRatesByOwner,
  buildOwnerCells,
} = require('./commission');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const MOIS = [
  'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
  'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre',
];

/** « 2026-11 » → « Novembre 2026 ». */
function monthLabel(ym) {
  const [y, m] = ym.split('-');
  return `${MOIS[Number(m) - 1]} ${y}`;
}

/** La commission est-elle prélevée à l'encaissement, ou seulement au reversement ? */
async function commissionAtCollection(tenantId, db) {
  const [rows] = await db.query(
    'SELECT gl_commission_timing FROM tenants WHERE id = :tenantId LIMIT 1',
    { tenantId },
  );
  return (rows[0]?.gl_commission_timing ?? 'encaissement') === 'encaissement';
}

function emptyMonth(ym) {
  return {
    ym,
    label: monthLabel(ym),
    rent: 0,
    openingDebt: 0,
    prorata: 0,
    chargeCredits: 0,
    expenses: 0,
    commission: 0,
    collected: 0,
    ownerShare: 0,
    paidOut: 0,
    monthRemaining: 0,
    balance: 0,
  };
}

/**
 * Relevé mois par mois, du plus récent au plus ancien.
 *
 * Chaque ligne : ce qui est entré (loyers, dette initiale réglée, prorata d'entrée, charges
 * créditées), ce qui en a été retiré (dépenses rattachées à ses Biens, commission du cabinet), ce
 * qui lui revient, ce qui lui a été versé, et deux soldes — celui du mois seul et le cumulé.
 *
 * Les deux soldes répondent à deux questions différentes, et l'utilisateur a demandé les deux :
 * « ce mois-ci, reste-t-il quelque chose à lui verser ? » (mois seul) et « au total, que détenons-
 * nous pour lui ? » (cumulé, arriérés des mois précédents compris).
 *
 * `scopeAgentId` n'est volontairement PAS appliqué, comme pour `getEscrowBalances` : un relevé
 * amputé des Biens hors portée afficherait un solde faux, ce qui est pire que de ne rien montrer.
 * La route décide qui a le droit de voir ce relevé.
 */
async function getOwnerMonthlyStatement(tenantId, ownerId, db = pool) {
  const [atCollection, flows, ratesByOwner] = await Promise.all([
    commissionAtCollection(tenantId, db),
    loadOwnerFlows(tenantId, db),
    loadRatesByOwner(tenantId, db),
  ]);

  const months = new Map();
  const touch = (ym) => {
    if (!months.has(ym)) months.set(ym, emptyMonth(ym));
    return months.get(ym);
  };

  for (const cell of buildOwnerCells(flows, ratesByOwner).values()) {
    if (cell.ownerId !== ownerId) continue;
    const m = touch(cell.ym);
    m.rent += cell.rent;
    m.openingDebt += cell.openingDebt;
    m.prorata += cell.prorata;
    m.expenses += cell.expenses;
    m.commission += cell.commission;
  }

  // Charges SONEB/SBEE ajoutées au solde (transferts internes, annulées exclues).
  const [creditRows] = await db.query(
    `SELECT DATE_FORMAT(paid_at, '%Y-%m') AS ym, COALESCE(SUM(amount), 0) AS total
     FROM owner_charge_remittances
     WHERE tenant_id = :tenantId AND owner_id = :ownerId AND kind = 'balance' AND deleted_at IS NULL
     GROUP BY ym`,
    { tenantId, ownerId },
  );
  for (const r of creditRows) touch(r.ym).chargeCredits += Number(r.total);

  const [payoutRows] = await db.query(
    `SELECT DATE_FORMAT(paid_at, '%Y-%m') AS ym, COALESCE(SUM(amount), 0) AS total
     FROM owner_payouts
     WHERE tenant_id = :tenantId AND owner_id = :ownerId
     GROUP BY ym`,
    { tenantId, ownerId },
  );
  for (const r of payoutRows) touch(r.ym).paidOut += Number(r.total);

  // Du plus ANCIEN au plus récent pour cumuler, puis inversé à la fin pour l'affichage.
  const ordered = [...months.values()].sort((a, b) => a.ym.localeCompare(b.ym));
  let running = 0;
  for (const m of ordered) {
    m.collected = m.rent + m.openingDebt + m.prorata + m.chargeCredits;
    // Quand la commission n'est prélevée qu'au reversement, elle ne doit pas être déduite ici :
    // elle le serait deux fois (audit du 30/09/2026, voir getEscrowBalances).
    m.ownerShare = m.rent + m.openingDebt + m.prorata - m.expenses
      - (atCollection ? m.commission : 0) + m.chargeCredits;
    m.monthRemaining = m.ownerShare - m.paidOut;
    running += m.monthRemaining;
    m.balance = running;
  }

  const totals = ordered.reduce((t, m) => ({
    rent: t.rent + m.rent,
    openingDebt: t.openingDebt + m.openingDebt,
    prorata: t.prorata + m.prorata,
    chargeCredits: t.chargeCredits + m.chargeCredits,
    expenses: t.expenses + m.expenses,
    commission: t.commission + m.commission,
    collected: t.collected + m.collected,
    ownerShare: t.ownerShare + m.ownerShare,
    paidOut: t.paidOut + m.paidOut,
  }), {
    rent: 0, openingDebt: 0, prorata: 0, chargeCredits: 0,
    expenses: 0, commission: 0, collected: 0, ownerShare: 0, paidOut: 0,
  });

  return {
    months: ordered.reverse(),
    totals,
    balance: running,
    commissionAtCollection: atCollection,
  };
}

module.exports = { getOwnerMonthlyStatement, monthLabel, MONTH_RE };
