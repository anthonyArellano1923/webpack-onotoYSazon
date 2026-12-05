/**
 * Known customers (`customers` table): admin import, listing, editing and
 * soft delete (deleted_at) with restore.
 * - Import is idempotent by phone and all-or-nothing on validation.
 * - It never touches users, orders or stock (purely additive).
 * - Routes are admin-only through the real app (auth + role from DB).
 */
const h = require('./helpers');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { createApp } = require('../app');
const {
  importCustomers, listCustomers, updateCustomer, deleteCustomer, restoreCustomer,
} = require('../controllers/customers.controller');

/**
 * Calls importCustomers with a body.
 * @param {object} body
 * @returns {ReturnType<typeof h.mockRes>}
 */
function imp(body) {
  const res = h.mockRes();
  importCustomers({ body }, res);
  return res;
}

/** @returns {Array<object>} customers as listed by the admin endpoint. */
function list() {
  const res = h.mockRes();
  listCustomers({}, res);
  return res.body.customers;
}

/**
 * Calls updateCustomer (admin PATCH).
 * @param {number|string} id
 * @param {object} body
 * @returns {ReturnType<typeof h.mockRes>}
 */
function edit(id, body) {
  const res = h.mockRes();
  updateCustomer({ params: { id: String(id) }, body }, res);
  return res;
}

/**
 * Calls deleteCustomer (admin DELETE).
 * @param {number|string} id
 * @returns {ReturnType<typeof h.mockRes>}
 */
function del(id) {
  const res = h.mockRes();
  deleteCustomer({ params: { id: String(id) } }, res);
  return res;
}

/**
 * Calls restoreCustomer (admin POST /restore).
 * @param {number|string} id
 * @returns {ReturnType<typeof h.mockRes>}
 */
function restore(id) {
  const res = h.mockRes();
  restoreCustomer({ params: { id: String(id) } }, res);
  return res;
}

beforeEach(() => h.resetDb());

test('importa clientes con teléfono normalizado, temporada y origen', () => {
  const res = imp({
    season: 2025,
    source: 'excel-2025',
    customers: [
      { name: '  Ana  ', phone: '9 1234 5678', notes: '2025: 4 hallacas' },
      { name: 'Beto', phone: '+56 9 8765 4321' },
    ],
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { received: 2, created: 2, existing: 0, deleted: 0, duplicates: 0 });
  const rows = list();
  assert.deepEqual(rows.map((r) => [r.name, r.phone, r.first_season, r.source]), [
    ['Ana', '+56912345678', 2025, 'excel-2025'],
    ['Beto', '+56987654321', 2025, 'excel-2025'],
  ]);
  assert.equal(rows[0].notes, '2025: 4 hallacas');
});

test('re-importar la misma lista no duplica ni pisa datos (idempotente por teléfono)', () => {
  const body = { customers: [{ name: 'Ana', phone: '912345678' }] };
  imp(body);
  const again = imp({ customers: [{ name: 'Ana Cambiada', phone: '+56912345678' }] });
  assert.deepEqual(again.body, { received: 1, created: 0, existing: 1, deleted: 0, duplicates: 0 });
  assert.equal(list().length, 1);
  assert.equal(list()[0].name, 'Ana');
});

test('teléfono repetido dentro de la misma carga se guarda una vez', () => {
  const res = imp({ customers: [
    { name: 'Carla', phone: '912345678' },
    { name: 'Carla B', phone: '+56912345678' },
  ] });
  assert.deepEqual(res.body, { received: 2, created: 1, existing: 0, deleted: 0, duplicates: 1 });
  assert.equal(list()[0].name, 'Carla');
});

test('una entrada inválida rechaza la carga completa sin escribir nada', () => {
  const res = imp({ customers: [
    { name: 'Ok', phone: '912345678' },
    { name: 'Extranjero', phone: '+58 412 1234567' },
    { name: '', phone: '987654321' },
  ] });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body.invalid.map((i) => i.index), [1, 2]);
  assert.equal(list().length, 0);
});

test('valida la forma del body', () => {
  assert.equal(imp({}).statusCode, 400);
  assert.equal(imp({ customers: [] }).statusCode, 400);
  assert.equal(imp({ customers: [{ name: 'A', phone: '912345678' }], season: 'x' }).statusCode, 400);
  assert.equal(imp({ customers: [{ name: 'A', phone: '912345678' }], source: '' }).statusCode, 400);
  assert.equal(imp({ customers: [{ name: 'A', phone: '912345678', notes: 5 }] }).statusCode, 400);
});

test('no crea usuarios: el cliente importado puede registrarse después con su teléfono', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678' }] });
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);
  assert.equal(list()[0].account_user_id, null);

  // Registro posterior con el mismo teléfono: users acepta la fila y el
  // listado la reconoce como cuenta existente.
  const user = h.createUser('+56912345678');
  assert.equal(list()[0].account_user_id, user.id);
});

test('importar no toca pedidos ni stock', () => {
  h.addStock(20);
  h.webOrder({ hallacas: 3 });
  const before = {
    stock: h.getStock(),
    orders: h.db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,
    moves: h.db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n,
  };
  imp({ customers: [{ name: 'Ana', phone: '912345678' }] });
  assert.deepEqual({
    stock: h.getStock(),
    orders: h.db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,
    moves: h.db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n,
  }, before);
});

/* ------------------------------ edición (PATCH) ------------------------------ */

test('editar nombre, teléfono y notas normaliza el teléfono', () => {
  imp({ customers: [{ name: 'Clienta', phone: '912345678', notes: 'vieja' }] });
  const id = list()[0].id;
  const res = edit(id, { name: '  Clienta Ejemplo ', phone: '9 8765 4321', notes: 'clienta 2025' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.customer.name, 'Clienta Ejemplo');
  assert.equal(res.body.customer.phone, '+56987654321');
  assert.equal(res.body.customer.notes, 'clienta 2025');
});

test('edición parcial: solo cambia lo enviado; notes vacío las borra', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678', notes: 'x' }] });
  const id = list()[0].id;
  assert.equal(edit(id, { notes: '' }).statusCode, 200);
  const row = list()[0];
  assert.deepEqual([row.name, row.phone, row.notes], ['Ana', '+56912345678', null]);
});

test('teléfono de otro cliente → 409 y no cambia nada', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678' }, { name: 'Beto', phone: '987654321' }] });
  const beto = list().find((c) => c.name === 'Beto');
  const res = edit(beto.id, { phone: '+56 9 1234 5678', name: 'Beto 2' });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'TELEFONO_DUPLICADO');
  assert.deepEqual(list().find((c) => c.id === beto.id).name, 'Beto');
});

test('volver a guardar su propio teléfono no es conflicto', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678' }] });
  assert.equal(edit(list()[0].id, { phone: '+56912345678' }).statusCode, 200);
});

test('teléfono inválido, nombre vacío, body vacío o id inválido → 400; id inexistente → 404', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678' }] });
  const id = list()[0].id;
  const bad = edit(id, { phone: '+58 412 1234567' });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.code, 'TELEFONO_INVALIDO');
  assert.equal(edit(id, { name: '   ' }).statusCode, 400);
  assert.equal(edit(id, {}).statusCode, 400);
  assert.equal(edit('abc', { name: 'X' }).statusCode, 400);
  assert.equal(edit(id + 999, { name: 'X' }).statusCode, 404);
  assert.equal(list()[0].phone, '+56912345678');
});

/* ------------------------------ borrado lógico ------------------------------ */

test('borrar marca deleted_at sin eliminar la fila y el GET lo excluye', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678' }, { name: 'Beto', phone: '987654321' }] });
  const ana = list().find((c) => c.name === 'Ana');
  const res = del(ana.id);
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.customer.deleted_at);
  assert.deepEqual(list().map((c) => c.name), ['Beto']);
  assert.ok(h.db.prepare('SELECT deleted_at FROM customers WHERE id = ?').get(ana.id).deleted_at);
});

test('borrar dos veces → 404; inexistente → 404; id inválido → 400', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678' }] });
  const id = list()[0].id;
  assert.equal(del(id).statusCode, 200);
  assert.equal(del(id).statusCode, 404);
  assert.equal(del(id + 999).statusCode, 404);
  assert.equal(del('x').statusCode, 400);
});

test('restaurar deshace el borrado; restaurar uno activo → 404', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678', notes: 'n' }] });
  const id = list()[0].id;
  assert.equal(restore(id).statusCode, 404);
  del(id);
  const res = restore(id);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.customer.deleted_at, null);
  assert.deepEqual(list().map((c) => [c.name, c.notes]), [['Ana', 'n']]);
});

test('import no revive a un borrado: lo cuenta como deleted y no lo toca', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678' }] });
  del(list()[0].id);
  const res = imp({ customers: [{ name: 'Ana Nueva', phone: '912345678' }, { name: 'Beto', phone: '987654321' }] });
  assert.deepEqual(res.body, { received: 2, created: 1, existing: 0, deleted: 1, duplicates: 0 });
  assert.deepEqual(list().map((c) => c.name), ['Beto']);
  const row = h.db.prepare("SELECT name, deleted_at FROM customers WHERE phone = '+56912345678'").get();
  assert.equal(row.name, 'Ana');
  assert.ok(row.deleted_at);
});

test('PATCH sobre un borrado → 404; con el teléfono de un borrado → 409 TELEFONO_DE_BORRADO', () => {
  imp({ customers: [{ name: 'Ana', phone: '912345678' }, { name: 'Beto', phone: '987654321' }] });
  const ana = list().find((c) => c.name === 'Ana');
  const beto = list().find((c) => c.name === 'Beto');
  del(ana.id);
  assert.equal(edit(ana.id, { name: 'X' }).statusCode, 404);
  const res = edit(beto.id, { phone: '912345678' });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'TELEFONO_DE_BORRADO');
  assert.equal(list()[0].phone, '+56987654321');
});

/* ------------------------------ HTTP (app real) ------------------------------ */

let server;
let baseUrl;

before(async () => {
  await new Promise((resolve) => { server = createApp().listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

/**
 * Inserts a user with the given role and returns a signed JWT for it.
 * @param {'admin'|'customer'} role
 * @returns {string}
 */
function tokenFor(role) {
  const phone = role === 'admin' ? '+56911112222' : '+56933334444';
  const id = h.db.prepare(
    "INSERT INTO users (name, phone, password_hash, role) VALUES ('U', ?, 'x', ?)"
  ).run(phone, role).lastInsertRowid;
  return jwt.sign({ sub: id, phone, role }, process.env.JWT_SECRET);
}

test('HTTP: solo admin puede importar y listar', async () => {
  const body = JSON.stringify({ season: 2025, customers: [{ name: 'Ana', phone: '912345678' }] });
  const post = (token) => fetch(`${baseUrl}/api/admin/customers/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body,
  });

  assert.equal((await post(null)).status, 401);
  assert.equal((await post(tokenFor('customer'))).status, 403);

  const admin = tokenFor('admin');
  const ok = await post(admin);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).created, 1);

  const res = await fetch(`${baseUrl}/api/admin/customers`, { headers: { Authorization: `Bearer ${admin}` } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).customers.map((c) => c.phone), ['+56912345678']);
});

test('HTTP: PATCH de cliente es solo admin', async () => {
  const id = h.db.prepare("INSERT INTO customers (name, phone) VALUES ('Ana', '+56912345678')").run().lastInsertRowid;
  const patchAs = (token) => fetch(`${baseUrl}/api/admin/customers/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ name: 'Ana B' }),
  });
  assert.equal((await patchAs(null)).status, 401);
  assert.equal((await patchAs(tokenFor('customer'))).status, 403);
  const ok = await patchAs(tokenFor('admin'));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).customer.name, 'Ana B');
});

test('HTTP: DELETE y restore de cliente son solo admin', async () => {
  const id = h.db.prepare("INSERT INTO customers (name, phone) VALUES ('Ana', '+56912345678')").run().lastInsertRowid;
  const call = (method, path, token) => fetch(`${baseUrl}/api/admin/customers/${id}${path}`, {
    method, headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  assert.equal((await call('DELETE', '', null)).status, 401);
  assert.equal((await call('DELETE', '', tokenFor('customer'))).status, 403);
  const admin = tokenFor('admin');
  assert.equal((await call('DELETE', '', admin)).status, 200);
  assert.equal((await call('DELETE', '', admin)).status, 404);
  assert.equal((await call('POST', '/restore', null)).status, 401);
  assert.equal((await call('POST', '/restore', admin)).status, 200);
});
