'use strict';

/**
 * Le mois « AAAA-MM » comme unité de période, partagé par le cycle des charges (étape 2) et sa
 * clôture (étape 3). Dans son propre module pour une raison précise : la clôture doit pouvoir
 * verrouiller le cycle (`assertMonthOpen`) sans que le cycle et elle s'importent mutuellement.
 */

const { ApiError } = require('../middleware/error');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Premier et dernier jour d'un mois « AAAA-MM ». */
function monthBounds(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${String(last).padStart(2, '0')}` };
}

function assertMonth(month) {
  if (!MONTH_RE.test(String(month || ''))) throw new ApiError(400, 'Mois invalide (attendu AAAA-MM)');
  return month;
}

module.exports = { MONTH_RE, monthBounds, assertMonth };
