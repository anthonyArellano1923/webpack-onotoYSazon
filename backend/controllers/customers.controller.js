/**
 * Clientes conocidos (tabla `customers`): importación, listado, edición y
 * borrado lógico (deleted_at) para el admin.
 *
 * Reglas con clientes borrados (phone sigue UNIQUE, así que el borrado
 * conserva su teléfono reservado; se recupera con restore, no re-importando):
 * - GET no los muestra.
 * - import NO los revive: su teléfono cuenta como `deleted` y se omite.
 * - PATCH sobre un borrado → 404; PATCH con el teléfono de un borrado → 409
 *   TELEFONO_DE_BORRADO (restaurarlo primero).
 * - DELETE de uno ya borrado → 404; restore de uno no borrado → 404.
 *
 * Tabla aislada a propósito: no se crea nada en `users` (su phone UNIQUE
 * bloquearía el registro futuro de la persona con 409) y no se toca orders,
 * stock ni tandas.
 *
 * Datos personales: estos handlers no registran nombres ni teléfonos en logs.
 */
const { db } = require('../database/db');
const { normalizePhone } = require('../utils/phone');
const { sendError, parsePositiveId } = require('../utils/httpError');

/** Max customers per import request (the JSON body limit is 10kb anyway). */
const MAX_IMPORT = 200;
const MAX_NAME = 100;
const MAX_NOTES = 300;
const MAX_SOURCE = 40;

/** Columns returned for a single customer (same shape as the list). */
const CUSTOMER_SELECT = `
  SELECT c.id, c.name, c.phone, c.notes, c.first_season, c.source, c.user_id, c.created_at, c.deleted_at,
         COALESCE(c.user_id, (SELECT u.id FROM users u WHERE u.phone = c.phone)) AS account_user_id
  FROM customers c
`;

/** Active (not soft-deleted) customers only. */
const ACTIVE = 'c.deleted_at IS NULL';

/**
 * Validates and normalizes one customer entry of an import.
 * @param {unknown} raw - Entry as received ({ name, phone, notes? }).
 * @returns {{ok: true, value: {name: string, phone: string, notes: string|null}} | {ok: false, error: string}}
 */
function parseEntry(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Entrada inválida.' };
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > MAX_NAME) return { ok: false, error: `Nombre requerido (máx. ${MAX_NAME}).` };
  const phone = normalizePhone(raw.phone);
  if (!phone) return { ok: false, error: 'Teléfono inválido (móvil chileno).' };
  let notes = null;
  if (raw.notes !== undefined && raw.notes !== null) {
    if (typeof raw.notes !== 'string' || raw.notes.length > MAX_NOTES) {
      return { ok: false, error: `Notas inválidas (máx. ${MAX_NOTES}).` };
    }
    notes = raw.notes.trim() || null;
  }
  return { ok: true, value: { name, phone, notes } };
}

/**
 * POST /api/admin/customers/import
 * Body: { customers: [{ name, phone, notes? }], season?: number, source?: string }
 *
 * All-or-nothing validation: if any entry is invalid, nothing is written and
 * the response lists the offending indexes. Idempotent by phone: a phone that
 * already exists is left untouched (counted as `existing`, or as `deleted`
 * when it belongs to a soft-deleted customer, which is NOT revived), and a
 * phone repeated inside the same request is kept once (`duplicates`).
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function importCustomers(req, res) {
  const { customers, season, source } = req.body || {};
  if (!Array.isArray(customers) || customers.length === 0 || customers.length > MAX_IMPORT) {
    return res.status(400).json({ error: `customers debe ser una lista de 1 a ${MAX_IMPORT} clientes.` });
  }
  if (season !== undefined && season !== null
      && !(Number.isInteger(season) && season >= 2000 && season <= 2100)) {
    return res.status(400).json({ error: 'season debe ser un año (p. ej. 2025).' });
  }
  if (source !== undefined && (typeof source !== 'string' || !source.trim() || source.length > MAX_SOURCE)) {
    return res.status(400).json({ error: `source inválido (máx. ${MAX_SOURCE}).` });
  }

  const invalid = [];
  const parsed = [];
  customers.forEach((raw, index) => {
    const r = parseEntry(raw);
    if (r.ok) parsed.push(r.value);
    else invalid.push({ index, error: r.error });
  });
  if (invalid.length) {
    return res.status(400).json({ error: 'Hay clientes inválidos; no se importó nada.', invalid });
  }

  // First occurrence of a phone wins inside the batch.
  const seen = new Set();
  const unique = parsed.filter((c) => (seen.has(c.phone) ? false : seen.add(c.phone)));
  const duplicates = parsed.length - unique.length;

  try {
    const insert = db.prepare(`
      INSERT INTO customers (name, phone, notes, first_season, source)
      VALUES (@name, @phone, @notes, @season, @source)
      ON CONFLICT(phone) DO NOTHING
    `);
    const isDeleted = db.prepare('SELECT 1 FROM customers WHERE phone = ? AND deleted_at IS NOT NULL');
    const { created, deleted } = db.transaction(() => unique.reduce((acc, c) => {
      const changes = insert.run({ ...c, season: season ?? null, source: source ? source.trim() : 'import' }).changes;
      if (changes) acc.created += 1;
      else if (isDeleted.get(c.phone)) acc.deleted += 1;
      return acc;
    }, { created: 0, deleted: 0 })).immediate();

    return res.status(200).json({
      received: customers.length,
      created,
      existing: unique.length - created - deleted,
      deleted,
      duplicates,
    });
  } catch (err) {
    return sendError(res, err, 'No se pudo importar clientes.', 'importCustomers');
  }
}

/**
 * GET /api/admin/customers
 * Lists known, non-deleted customers. `account_user_id` is the linked user, or the user
 * that already registered with the same phone (so the admin can tell who
 * already has an account even before linking).
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function listCustomers(req, res) {
  try {
    const customers = db.prepare(`${CUSTOMER_SELECT} WHERE ${ACTIVE} ORDER BY c.name COLLATE NOCASE, c.id`).all();
    return res.json({ customers });
  } catch (err) {
    return sendError(res, err, 'No se pudo obtener clientes.', 'listCustomers');
  }
}

/**
 * PATCH /api/admin/customers/:id
 * Partial update of name, phone and/or notes (only the fields present).
 * - phone is normalized with normalizePhone → 400 if invalid, 409 if another
 *   customer already has it (TELEFONO_DE_BORRADO if that one is deleted).
 * - A deleted (or missing) customer → 404.
 * - notes: empty string or null clears them.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function updateCustomer(req, res) {
  const id = parsePositiveId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ID inválido.' });

  const body = req.body || {};
  const sets = {};
  if (body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > MAX_NAME) return res.status(400).json({ error: `Nombre requerido (máx. ${MAX_NAME}).` });
    sets.name = name;
  }
  if (body.phone !== undefined) {
    const phone = normalizePhone(body.phone);
    if (!phone) return res.status(400).json({ error: 'Teléfono inválido (móvil chileno).', code: 'TELEFONO_INVALIDO' });
    sets.phone = phone;
  }
  if (body.notes !== undefined) {
    if (body.notes !== null && (typeof body.notes !== 'string' || body.notes.length > MAX_NOTES)) {
      return res.status(400).json({ error: `Notas inválidas (máx. ${MAX_NOTES}).` });
    }
    sets.notes = body.notes ? body.notes.trim() || null : null;
  }
  if (Object.keys(sets).length === 0) {
    return res.status(400).json({ error: 'Nada que actualizar (name, phone o notes).' });
  }

  try {
    const result = db.transaction(() => {
      if (!db.prepare(`SELECT 1 FROM customers c WHERE c.id = ? AND ${ACTIVE}`).get(id)) return { notFound: true };
      const owner = sets.phone
        && db.prepare('SELECT deleted_at FROM customers WHERE phone = ? AND id <> ?').get(sets.phone, id);
      if (owner) return { conflict: owner.deleted_at ? 'deleted' : 'active' };
      const cols = Object.keys(sets).map((k) => `${k} = @${k}`).join(', ');
      db.prepare(`UPDATE customers SET ${cols} WHERE id = @id`).run({ ...sets, id });
      return { customer: db.prepare(`${CUSTOMER_SELECT} WHERE c.id = ?`).get(id) };
    }).immediate();

    if (result.notFound) return res.status(404).json({ error: 'Cliente no encontrado.' });
    if (result.conflict === 'deleted') {
      return res.status(409).json({
        error: 'Ese teléfono es de un cliente borrado. Restáuralo en vez de reutilizar el número.',
        code: 'TELEFONO_DE_BORRADO',
      });
    }
    if (result.conflict) {
      return res.status(409).json({ error: 'Ese teléfono ya es de otro cliente.', code: 'TELEFONO_DUPLICADO' });
    }
    return res.json({ customer: result.customer });
  } catch (err) {
    return sendError(res, err, 'No se pudo actualizar el cliente.', 'updateCustomer');
  }
}

/**
 * Sets or clears deleted_at for one customer, only if it is in the opposite state.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {boolean} remove - true marks deleted (DELETE), false restores.
 * @returns {import('express').Response}
 */
function setDeleted(req, res, remove) {
  const id = parsePositiveId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ID inválido.' });
  try {
    const sql = remove
      ? "UPDATE customers SET deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL"
      : 'UPDATE customers SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL';
    if (db.prepare(sql).run(id).changes === 0) {
      return res.status(404).json({ error: remove ? 'Cliente no encontrado.' : 'No hay un cliente borrado con ese ID.' });
    }
    return res.json({ customer: db.prepare(`${CUSTOMER_SELECT} WHERE c.id = ?`).get(id) });
  } catch (err) {
    return sendError(res, err, 'No se pudo actualizar el cliente.', remove ? 'deleteCustomer' : 'restoreCustomer');
  }
}

/**
 * DELETE /api/admin/customers/:id — soft delete (sets deleted_at, keeps the row).
 * 404 if it does not exist or was already deleted.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function deleteCustomer(req, res) {
  return setDeleted(req, res, true);
}

/**
 * POST /api/admin/customers/:id/restore — undo of the soft delete.
 * 404 if it does not exist or is not deleted.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function restoreCustomer(req, res) {
  return setDeleted(req, res, false);
}

module.exports = {
  importCustomers, listCustomers, updateCustomer, deleteCustomer, restoreCustomer, MAX_IMPORT,
};
