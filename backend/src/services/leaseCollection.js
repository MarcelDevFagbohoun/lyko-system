'use strict';

/**
 * L'encaissement groupé (demande utilisateur du 2026-12-09) :
 *
 *   « Je veux qu'on puisse ajouter directement, lors d'un paiement du loyer, d'autres paiements
 *     comme frais de poubelle, pénalité, les charges aussi. Si il y a déjà une charge enregistrée,
 *     le montant paraît directement là et il peut modifier. »
 *
 * Un locataire qui passe à la caisse donne UNE somme. Jusqu'ici il fallait quatre écrans pour la
 * noter — loyer, charges, pénalités, dette initiale — chacun avec son reçu. Ce service donne la
 * liste de tout ce qu'il doit, puis enregistre en une seule opération ce qu'il règle.
 *
 * ── Ce que ce service n'est PAS ────────────────────────────────────────────────────────────────
 * Il ne réécrit aucun des quatre mécanismes d'encaissement : il les appelle. Chacun porte sa propre
 * idempotence, ses verrous de période comptable, ses écritures et ses garde-fous, éprouvés par la
 * suite de tests. Les réunir dans une seule transaction aurait demandé de refondre le code le plus
 * sensible de l'application — le risque dépasse le gain.
 *
 * La conséquence, assumée et dite à l'écran : si une ligne échoue (période close, montant devenu
 * supérieur au reste dû parce qu'un collègue a encaissé entre-temps), les lignes déjà passées
 * restent enregistrées. On s'arrête là, on dit exactement ce qui est passé et ce qui ne l'est pas,
 * et le reçu ne porte que ce qui a réellement été encaissé. L'écran recalculant ce qui reste dû à
 * la source, la reprise est immédiate : rien ne se perd, rien ne se double.
 */

const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const leasePayments = require('./leasePayments');
const utilityCharges = require('./utilityCharges');
const { computeRentOwed } = require('./rentTracking');
const { chargeLabelOf } = require('../constants/charges');
const { isoDate } = require('../utils/dates');
const { OPENING_DEBT_TYPE_LABELS } = require('../constants/openingDebt');
const { getPermissions } = require('./permissions');
const logger = require('../utils/logger');

/** Les natures de ligne qu'un encaissement peut porter. */
const LINE_KINDS = ['loyer', 'charge', 'penalite', 'dette', 'libre'];

/**
 * La permission qu'exige CHAQUE nature de ligne.
 *
 * `loyers_encaisser` et `charges_enregistrer` sont deux droits distincts, et le catalogue les sépare
 * exprès : un comptable peut régler les charges d'un bien sans avoir à toucher aux loyers. Réunir
 * les encaissements dans un seul écran ne doit pas réunir les droits par la bande — l'écran ne
 * montre à chacun que les lignes qu'il peut encaisser, et le serveur le revérifie.
 *
 * Une ligne libre devient une charge locative : elle relève du droit sur les charges.
 */
const KIND_PERMISSION = {
  loyer: 'loyers_encaisser',
  penalite: 'loyers_encaisser',
  dette: 'loyers_encaisser',
  charge: 'charges_enregistrer',
  libre: 'charges_enregistrer',
};

/** Les natures que cet utilisateur a le droit d'encaisser. Le DG les a toutes. */
async function allowedKindsFor(user) {
  if (user.role === 'dg') return [...LINE_KINDS];
  const perms = await getPermissions(user.id, user.role);
  return LINE_KINDS.filter((kind) => perms.includes(KIND_PERMISSION[kind]));
}

const money = (v) => Math.round(Number(v) || 0);

// Le guichet lit ces libellés à voix haute au locataire : ils sont en français, jamais en ISO.
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin',
  'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

/** 'AAAA-MM' (ou 'AAAA-MM-JJ', dont on ne garde que le mois) → 'décembre 2026'. */
function frMonth(value) {
  const m = /^(\d{4})-(\d{2})/.exec(String(value ?? ''));
  if (!m) return null;
  return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

/** 'AAAA-MM-JJ' → '3 décembre 2026'. */
function frDay(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ''));
  if (!m) return null;
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

/**
 * La période d'une charge. Elle couvre presque toujours un mois civil entier : on le nomme
 * simplement. Sinon on donne les deux bornes, parce que le locataire doit pouvoir vérifier.
 */
function frPeriod(start, end) {
  const s = isoDate(start);
  const e = isoDate(end);
  if (!s) return null;
  if (!e) return frDay(s);
  const sameMonth = s.slice(0, 7) === e.slice(0, 7);
  const firstDay = s.endsWith('-01');
  const lastDay = new Date(`${e}T00:00:00Z`).getUTCDate()
    === new Date(Date.UTC(Number(e.slice(0, 4)), Number(e.slice(5, 7)), 0)).getUTCDate();
  if (sameMonth && firstDay && lastDay) return frMonth(s);
  return `${frDay(s)} → ${frDay(e)}`;
}

/**
 * Tout ce que doit le locataire d'un bail, ligne par ligne, avec le reste dû de chacune.
 * C'est ce que l'écran affiche avant toute saisie.
 *
 * `allowedKinds` (défaut : tout) ne garde que les natures que l'appelant a le droit d'encaisser :
 * un comptable sans `loyers_encaisser` voit les charges du bail, pas son loyer en retard.
 */
async function getDue(tenantId, leaseId, scopeAgentId, allowedKinds = LINE_KINDS) {
  const conn = await pool.getConnection();
  try {
    // Le chargement passe par `listOpeningDebtItems`, qui applique déjà le portefeuille de l'agent
    // et lève 404 hors périmètre : inutile de dupliquer ce contrôle ici.
    const [[lease]] = await conn.query(
      `SELECT l.* FROM leases l WHERE l.id = :leaseId AND l.tenant_id = :tenantId LIMIT 1`,
      { leaseId, tenantId },
    );
    if (!lease) throw new ApiError(404, 'Bail introuvable');

    const [payRows] = await conn.query(
      `SELECT covers_month, covers_period_start, amount FROM rent_payments
        WHERE lease_id = :leaseId AND deleted_at IS NULL`,
      { leaseId },
    );
    const isCalendaire = lease.rent_due_day != null;
    const payments = payRows.map((r) => ({
      coversMonth: isCalendaire
        ? r.covers_month
        : String(r.covers_period_start instanceof Date
          ? r.covers_period_start.toISOString().slice(0, 10)
          : r.covers_period_start).slice(0, 10),
      amount: Number(r.amount),
    }));
    const rhythm = { mode: isCalendaire ? 'calendaire' : 'jour_fixe' };
    // Un bail terminé ne doit plus de loyer courant : le montant viendrait d'un calcul qui court
    // encore sur des mois postérieurs à la sortie.
    const rent = lease.status === 'active'
      ? computeRentOwed({ lease, payments, rhythm })
      : { rentOwed: 0, unpaidMonths: 0, arrears: null };
    const rentOwed = money(rent.rentOwed);

    const [charges, fees, debtItems] = await Promise.all([
      utilityCharges.listCharges(tenantId, scopeAgentId, { leaseId }),
      leasePayments.listLateFees(tenantId, leaseId, scopeAgentId),
      leasePayments.listOpeningDebtItems(tenantId, leaseId, scopeAgentId),
    ]);
    // `listLateFees` renvoie les lignes brutes et les règlements à part : on recompose le reste dû.
    const lateFees = fees.rows.map((r) => ({
      id: r.id,
      amount: Number(r.amount),
      paid: Number(fees.paidById.get(r.id) ?? 0),
      reason: r.reason,
      appliedAt: r.applied_at instanceof Date ? r.applied_at.toISOString().slice(0, 10) : r.applied_at,
    }));

    const monthlyRent = lease.monthly_rent == null ? null : money(lease.monthly_rent);
    // Le loyer est la SEULE ligne qui peut dépasser ce qui est dû : un locataire règle souvent
    // plusieurs mois d'un coup, et `createPayment` répartit l'excédent sur les mois suivants en
    // générant une quittance par mois. Il est donc proposé même quand le bail est à jour — c'est
    // l'avance. Les autres pièces, elles, ont un montant fixe : les dépasser serait une faute de
    // saisie, jamais une intention.
    const rentLine = lease.status === 'active' && monthlyRent != null ? [{
      kind: 'loyer',
      refId: null,
      // Un seul mois dû : on le nomme, comme le guichetier le dirait. Plusieurs : nommer le
      // premier laisserait croire que le montant ne couvre que lui — on annonce le nombre.
      label: rentOwed === 0
        ? 'Loyer en avance'
        : (rent.unpaidMonths === 1 && frMonth(rent.arrears?.nextDueMonth)
          ? `Loyer ${frMonth(rent.arrears.nextDueMonth)}`
          : 'Loyer en retard'),
      detail: rentOwed === 0
        ? 'Aucun loyer en retard — ce montant couvrira les mois à venir.'
        : (rent.unpaidMonths > 1
          ? `${rent.unpaidMonths} mois impayés${frMonth(rent.arrears?.nextDueMonth) ? ` depuis ${frMonth(rent.arrears.nextDueMonth)}` : ''}`
          : null),
      remaining: rentOwed,
      suggested: rentOwed > 0 ? rentOwed : monthlyRent,
      allowsExcess: true,
    }] : [];

    const lines = [
        ...rentLine,
        // `listCharges` renvoie les lignes brutes de la base : colonnes SQL, pas de camelCase.
        ...charges
          .filter((c) => money(Number(c.amount) - Number(c.paid_total ?? 0)) > 0)
          .map((c) => ({
            kind: 'charge',
            refId: c.id,
            label: chargeLabelOf(c.utility_type, c.label),
            detail: frPeriod(c.period_start, c.period_end),
            remaining: money(Number(c.amount) - Number(c.paid_total ?? 0)),
            suggested: money(Number(c.amount) - Number(c.paid_total ?? 0)),
            allowsExcess: false,
          })),
        ...lateFees
          .filter((f) => money(f.amount - f.paid) > 0)
          .map((f) => ({
            kind: 'penalite',
            refId: f.id,
            label: 'Pénalité de retard',
            detail: f.reason || (f.appliedAt ? `appliquée le ${frDay(f.appliedAt)}` : null),
            remaining: money(f.amount - f.paid),
            suggested: money(f.amount - f.paid),
            allowsExcess: false,
          })),
        ...debtItems
          .filter((i) => money(i.remaining) > 0)
          .map((i) => ({
            kind: 'dette',
            refId: i.id,
            label: i.label || OPENING_DEBT_TYPE_LABELS[i.debtType] || 'Dette initiale',
            detail: frMonth(i.periodMonth) || i.periodMonth || null,
            remaining: money(i.remaining),
            suggested: money(i.remaining),
            allowsExcess: false,
          })),
    ];

    return {
      leaseId,
      leaseStatus: lease.status,
      monthlyRent,
      // Les natures encaissables par l'appelant : l'écran s'y fie pour proposer — ou non — la ligne
      // libre, qui ne figure dans aucun « dû » puisqu'elle se saisit au guichet.
      allowedKinds: LINE_KINDS.filter((k) => allowedKinds.includes(k)),
      lines: lines.filter((l) => allowedKinds.includes(l.kind)),
    };
  } finally {
    conn.release();
  }
}

function assertLines(lines, allowedKinds = LINE_KINDS) {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new ApiError(400, 'Cochez au moins une ligne à encaisser.');
  }
  const seen = new Set();
  for (const line of lines) {
    if (!LINE_KINDS.includes(line.kind)) throw new ApiError(400, 'Nature de ligne inconnue.');
    // L'écran ne propose que les natures autorisées, mais l'écran ne décide pas : une requête
    // fabriquée à la main doit buter ici, AVANT la moindre écriture.
    if (!allowedKinds.includes(line.kind)) {
      throw new ApiError(403, KIND_PERMISSION[line.kind] === 'charges_enregistrer'
        ? "Vous n'avez pas le droit d'encaisser des charges."
        : "Vous n'avez pas le droit d'encaisser des loyers, pénalités ou impayés d'entrée.");
    }
    if (money(line.amount) <= 0) throw new ApiError(400, 'Chaque ligne encaissée porte un montant.');
    if (line.kind === 'libre') {
      if (!String(line.label ?? '').trim()) {
        throw new ApiError(400, 'Une ligne libre doit porter un libellé : « poubelle », « clé perdue »…');
      }
      continue;
    }
    if (line.kind !== 'loyer' && line.refId == null) {
      throw new ApiError(400, 'Ligne incomplète : la pièce à régler n’est pas désignée.');
    }
    // Deux fois la même charge dans un seul encaissement enregistrerait deux règlements : le
    // second passerait pour un trop-perçu sans que personne ne l'ait voulu.
    const key = `${line.kind}:${line.refId ?? 'loyer'}`;
    if (seen.has(key)) throw new ApiError(400, 'La même ligne est encaissée deux fois.');
    seen.add(key);
  }
}

/**
 * La clé d'idempotence d'UNE ligne, dérivée de celle de l'envoi.
 *
 * Chaque ligne appelle un mécanisme de paiement différent, et deux lignes du même envoi ne doivent
 * pas se prendre pour un doublon l'une de l'autre : le suffixe les distingue. Sans clé, un envoi
 * rejoué (réseau perdu, bouton pressé deux fois) encaisserait tout une seconde fois.
 *
 * `request_idempotency_keys.idem_key` fait 64 caractères, et le client a le droit d'en envoyer
 * autant : on rogne la base pour que le suffixe tienne, plutôt que de laisser MySQL refuser
 * l'écriture au milieu d'un encaissement. Deux envois distincts dont les 44 premiers caractères
 * seraient identiques se verraient refuser le second (409) — jamais encaissé deux fois.
 */
function lineKey(base, suffix) {
  if (!base) return undefined;
  const tag = `:${suffix}`;
  return `${String(base).slice(0, 64 - tag.length)}${tag}`;
}

/**
 * Enregistre l'encaissement. Les lignes passent dans l'ordre où elles arrivent ; la première qui
 * échoue arrête tout et le résultat dit précisément ce qui a été enregistré avant elle.
 */
async function record(tenantId, userId, leaseId, scopeAgentId, data, allowedKinds = LINE_KINDS) {
  assertLines(data.lines, allowedKinds);
  const base = { paidAt: data.paidAt, notes: data.notes ?? null };

  const recorded = [];
  let failure = null;

  for (const line of data.lines) {
    const amount = money(line.amount);
    // Chaque ligne porte son moyen de règlement : un locataire vire son loyer et pose ses charges
    // en espèces le même jour. Sans précision, c'est celui de l'encaissement.
    const paymentMethod = line.paymentMethod || data.paymentMethod;
    const common = { ...base, paymentMethod };
    try {
      if (line.kind === 'loyer') {
        const r = await leasePayments.createPayment(tenantId, userId, leaseId, scopeAgentId, {
          ...common, amount,
          idempotencyKey: lineKey(data.idempotencyKey, 'loyer'),
        });
        // `createPayment` renvoie ses lignes sous `created`, chacune avec `paymentId` et le mois
        // couvert : de quoi proposer la quittance WhatsApp sans la chercher dans le registre.
        const created = r.created ?? [];
        recorded.push({
          ...line,
          amount,
          paymentMethod,
          monthsCovered: r.monthsCovered ?? null,
          paymentIds: created.map((p) => p.paymentId),
          coversMonth: created[0]?.coversMonth ?? null,
        });
      } else if (line.kind === 'charge') {
        await utilityCharges.recordManualPayment(tenantId, userId, line.refId, scopeAgentId, {
          ...common, amount, idempotencyKey: lineKey(data.idempotencyKey, `charge-${line.refId}`),
        });
        recorded.push({ ...line, amount, paymentMethod });
      } else if (line.kind === 'penalite') {
        await leasePayments.payLateFee(tenantId, userId, leaseId, line.refId, scopeAgentId, {
          ...common, amount, idempotencyKey: lineKey(data.idempotencyKey, `penalite-${line.refId}`),
        });
        recorded.push({ ...line, amount, paymentMethod });
      } else if (line.kind === 'dette') {
        await leasePayments.payOpeningDebtItem(tenantId, userId, leaseId, line.refId, scopeAgentId, {
          ...common, amount, idempotencyKey: lineKey(data.idempotencyKey, `dette-${line.refId}`),
        });
        recorded.push({ ...line, amount, paymentMethod });
      } else {
        // Une ligne libre devient une charge locative « autre », puis est réglée dans la foulée.
        // L'utilisateur a précisé (2026-12-09) que cet argent appartient au PROPRIÉTAIRE : la
        // charge locative est exactement ce mécanisme — elle lui revient à l'encaissement, part de
        // gestion du cabinet déduite. `other_incomes` aurait gardé l'argent au cabinet.
        const free = await utilityCharges.createFreeCharge(tenantId, userId, scopeAgentId, {
          leaseId, label: String(line.label).trim(), amount, billedAt: common.paidAt, notes: common.notes,
          idempotencyKey: lineKey(data.idempotencyKey, `libre-${recorded.length}`),
        });
        await utilityCharges.recordManualPayment(tenantId, userId, free.chargeId, scopeAgentId, {
          ...common, amount, idempotencyKey: lineKey(data.idempotencyKey, `libre-${recorded.length}-reg`),
        });
        recorded.push({ ...line, amount, paymentMethod, chargeId: free.chargeId });
      }
    } catch (err) {
      failure = {
        line: { kind: line.kind, refId: line.refId ?? null, label: line.label ?? null, amount },
        message: err.message,
        // L'erreur d'origine est conservée : si RIEN n'a été encaissé, on la relance telle quelle
        // plus bas. La remplacer par un 400 ferait répondre « formulaire invalide » à un bail hors
        // portefeuille, qui doit rester un 404.
        cause: err,
      };
      break;
    }
  }

  const total = recorded.reduce((sum, l) => sum + l.amount, 0);
  logger.info('Encaissement groupé', {
    tenantId, leaseId, lignes: recorded.length, total, interrompu: failure != null, by: userId,
  });

  if (recorded.length === 0 && failure) throw failure.cause;
  return {
    recorded,
    total,
    failure: failure ? { line: failure.line, message: failure.message } : null,
  };
}

/**
 * Les trois parties que porte le reçu : l'entreprise, le locataire et le logement. Le portefeuille
 * de l'agent s'applique ici aussi — sans quoi un agent pourrait tirer le reçu d'un bail qu'il ne
 * gère pas en changeant l'identifiant dans l'adresse.
 */
async function getReceiptParties(tenantId, leaseId, scopeAgentId) {
  const params = { tenantId, leaseId };
  let scope = '';
  if (scopeAgentId != null) {
    scope = ' AND p.agent_id = :scopeAgentId';
    params.scopeAgentId = scopeAgentId;
  }
  const [[lease]] = await pool.query(
    `SELECT l.id, u.code AS unit_code, p.code AS property_code,
            r.first_name, r.last_name
       FROM leases l
       JOIN renters r ON r.id = l.renter_id
       LEFT JOIN property_units u ON u.id = l.unit_id
       LEFT JOIN properties p ON p.id = u.property_id
      WHERE l.id = :leaseId AND l.tenant_id = :tenantId${scope} LIMIT 1`,
    params,
  );
  if (!lease) throw new ApiError(404, 'Bail introuvable');
  const [[tenant]] = await pool.query('SELECT * FROM tenants WHERE id = :id', { id: tenantId });
  if (!tenant) throw new ApiError(404, 'Entreprise introuvable');
  return {
    tenant,
    renter: { first_name: lease.first_name, last_name: lease.last_name },
    lease: { id: lease.id, unit_code: lease.unit_code, property_code: lease.property_code },
  };
}

module.exports = { getDue, record, getReceiptParties, allowedKindsFor, LINE_KINDS, KIND_PERMISSION };
