'use strict';

const { resolveOwnerAtDate } = require('../commission');
const { EXPENSE_CATEGORIES_NEVER_OWNER_ADVANCE } = require('../../constants/expenses');

/**
 * Comment comptabiliser une dépense : une dépense imputée à un BIEN est une avance faite pour le compte du
 * propriétaire en vigueur à la date (règle `depense_bien_proprietaire`, 4671) ; sans Bien, c'est une charge du
 * cabinet (règle propre à la catégorie). Voir db/seedGeneralLedger.js pour le détail comptable.
 * Renvoie `{ operationType, context }` (le `context` à fusionner avec ceux du fournisseur).
 *
 * Exception (charges locatives, étape 2) : une facture de régie payée sur un compteur GÉRÉ est bien imputée à
 * un bien, mais le propriétaire ne la supporte pas — ce sont les locataires qui remboursent. Elle garde donc
 * sa propre règle (`depense_charges_locatives`, compte 4674), sinon le reversement du propriétaire serait
 * amputé du montant total de la facture.
 */
async function resolveExpensePosting(conn, { tenantId, propertyId, category, entryDate, categoryOperationType }) {
  if (!propertyId) return { operationType: categoryOperationType, context: {} };
  if (EXPENSE_CATEGORIES_NEVER_OWNER_ADVANCE.includes(category)) {
    return { operationType: categoryOperationType, context: {} };
  }
  const ownerId =
    (await resolveOwnerAtDate(tenantId, propertyId, entryDate, conn)) ??
    (await conn.query('SELECT owner_id FROM properties WHERE id = :propertyId AND tenant_id = :tenantId', { propertyId, tenantId }))[0][0]?.owner_id;
  if (!ownerId) return { operationType: categoryOperationType, context: {} };
  return { operationType: 'depense_bien_proprietaire', context: { ownerId } };
}

module.exports = { resolveExpensePosting };
