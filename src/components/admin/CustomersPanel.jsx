/**
 * Pestaña "Clientes" del panel admin: lista de clientes conocidos (tabla
 * `customers`, p. ej. compradores 2025 importados) con edición en la propia
 * tarjeta de nombre, teléfono y notas, y borrado lógico con "Deshacer".
 *
 * Vive en su propio archivo para que AdminDashboard.jsx solo registre la
 * pestaña. Pensada para iPhone: tarjetas en vez de tabla (sin scroll
 * horizontal a 375 px), objetivos de 44 px y campos de 16 px.
 */
import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  adminGetCustomers, adminUpdateCustomer, adminDeleteCustomer, adminRestoreCustomer,
} from '../../services/api';
import { normalizePhone, phoneToDigits, phoneToWa } from '../../utils/phone';
import { IconWhatsapp, IconTrash } from '../Icons';
import './CustomersPanel.css';

/**
 * Lowercase, accent-free text for search.
 * @param {string} s
 * @returns {string}
 */
function fold(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/**
 * Formats +56912345678 as "+56 9 1234 5678" for reading.
 * @param {string} phone
 * @returns {string}
 */
function formatPhone(phone) {
  const d = phoneToDigits(phone);
  return d.length === 9 ? `+56 ${d[0]} ${d.slice(1, 5)} ${d.slice(5)}` : phone;
}

/**
 * Customers tab: loads GET /admin/customers, filters locally, edits one
 * customer at a time with PATCH /admin/customers/:id and soft-deletes with
 * DELETE (undo via POST /admin/customers/:id/restore).
 * @returns {JSX.Element}
 */
export default function CustomersPanel() {
  const [customers, setCustomers] = useState(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState(null);
  // Último cliente borrado, para ofrecer "Deshacer"; y error de una acción
  // (borrar/deshacer) que no debe reemplazar la lista.
  const [undo, setUndo] = useState(null);
  const [actionError, setActionError] = useState('');
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(() => {
    adminGetCustomers()
      .then((d) => { setCustomers(d.customers); setError(''); })
      .catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const visible = useMemo(() => {
    if (!customers) return [];
    const q = fold(query.trim());
    const qDigits = phoneToDigits(query);
    if (!q) return customers;
    return customers.filter((c) => fold(`${c.name} ${c.notes || ''}`).includes(q)
      || (qDigits.length >= 3 && c.phone.includes(qDigits)));
  }, [customers, query]);

  /** Replaces one customer in the list after a successful save. */
  function onSaved(updated) {
    setCustomers((list) => list.map((c) => (c.id === updated.id ? updated : c)));
    setEditingId(null);
  }

  /** Soft-deletes a customer after a confirmation that names them. */
  async function onDelete(c) {
    if (!window.confirm(`¿Borrar a ${c.name} de la lista de clientes? Podrás deshacerlo justo después.`)) return;
    setBusyId(c.id);
    setActionError('');
    try {
      await adminDeleteCustomer(c.id);
      setCustomers((list) => list.filter((x) => x.id !== c.id));
      setUndo(c);
    } catch (e) {
      setActionError(e.message);
    } finally {
      setBusyId(null);
    }
  }

  /** Restores the last deleted customer and reloads to keep the order. */
  async function onUndo() {
    if (!undo) return;
    setBusyId(undo.id);
    setActionError('');
    try {
      await adminRestoreCustomer(undo.id);
      setUndo(null);
      load();
    } catch (e) {
      setActionError(e.message);
    } finally {
      setBusyId(null);
    }
  }

  if (error && !customers) {
    return (
      <p className="auth-modal__error" role="alert">
        {error}{' '}
        <button className="btn btn--ghost" onClick={() => { setError(''); load(); }}>Reintentar</button>
      </p>
    );
  }
  if (!customers) return <p>Cargando…</p>;

  return (
    <section className="customers-panel" aria-label="Clientes">
      <div className="customers-panel__toolbar">
        <input className="form-input customers-panel__search" type="search" inputMode="search"
          placeholder="Buscar nombre o teléfono" aria-label="Buscar clientes por nombre, nota o teléfono"
          value={query} onChange={(e) => setQuery(e.target.value)} />
        <p className="customers-panel__count" aria-live="polite">
          {visible.length === customers.length
            ? `${customers.length} cliente${customers.length === 1 ? '' : 's'}`
            : `${visible.length} de ${customers.length}`}
        </p>
      </div>

      {actionError && <p className="auth-modal__error" role="alert" style={{ margin: '0 0 12px' }}>{actionError}</p>}
      {customers.length === 0 && <p>Aún no hay clientes cargados.</p>}
      {customers.length > 0 && visible.length === 0 && <p>Sin resultados para «{query}».</p>}

      <ul className="customers-list">
        {visible.map((c) => (
          <li key={c.id} className="customer-card">
            {editingId === c.id
              ? <CustomerForm customer={c} onSaved={onSaved} onCancel={() => setEditingId(null)} />
              : <CustomerView customer={c} busy={busyId === c.id}
                onEdit={() => setEditingId(c.id)} onDelete={() => onDelete(c)} />}
          </li>
        ))}
      </ul>

      {undo && (
        <div className="customers-undo" role="status">
          <span className="customers-undo__text">Se borró a <strong>{undo.name}</strong>.</span>
          <button className="btn btn--primary" onClick={onUndo} disabled={busyId === undo.id}>Deshacer</button>
          <button className="btn btn--glass customers-undo__close" onClick={() => setUndo(null)}
            aria-label="Cerrar aviso">×</button>
        </div>
      )}
    </section>
  );
}

/**
 * Read-only card content.
 * @param {{customer: object, busy: boolean, onEdit: () => void, onDelete: () => void}} props
 * @returns {JSX.Element}
 */
function CustomerView({ customer: c, busy, onEdit, onDelete }) {
  const wa = phoneToWa(c.phone);
  return (
    <>
      <div className="customer-card__head">
        <div style={{ minWidth: 0 }}>
          <p className="customer-card__name">
            {c.name}
            {c.account_user_id && <span className="customer-card__badge">con cuenta</span>}
          </p>
          <p className="customer-card__meta">
            {c.first_season ? `Temporada ${c.first_season}` : 'Sin temporada'}
          </p>
        </div>
        <button className="btn btn--glass customer-card__edit-btn" onClick={onEdit}
          aria-label={`Editar a ${c.name}`}>
          Editar
        </button>
      </div>
      {wa
        ? (
          <a className="customer-card__phone" href={`https://wa.me/${wa}`} target="_blank" rel="noopener noreferrer"
            aria-label={`WhatsApp de ${c.name}: ${formatPhone(c.phone)}`}>
            <IconWhatsapp size={18} /> {formatPhone(c.phone)}
          </a>
        )
        : <p className="customer-card__meta">{c.phone}</p>}
      {c.notes && <p className="customer-card__notes">{c.notes}</p>}
      <div className="customer-card__actions">
        <button className="btn btn--ghost customer-card__delete-btn" onClick={onDelete} disabled={busy}
          aria-label={`Borrar a ${c.name}`}>
          <IconTrash size={15} /> Borrar
        </button>
      </div>
    </>
  );
}

/**
 * Inline edit form. Validates the phone with the same rule as the backend
 * before sending; the server still decides (400 invalid, 409 duplicate).
 * @param {{customer: object, onSaved: (c: object) => void, onCancel: () => void}} props
 * @returns {JSX.Element}
 */
function CustomerForm({ customer, onSaved, onCancel }) {
  const [name, setName] = useState(customer.name);
  const [phone, setPhone] = useState(phoneToDigits(customer.phone));
  const [notes, setNotes] = useState(customer.notes || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function submit(e) {
    e.preventDefault();
    const normalized = normalizePhone(phone);
    if (!name.trim()) { setError('El nombre no puede quedar vacío.'); return; }
    if (!normalized) { setError('Teléfono inválido: 9 dígitos que empiecen con 9.'); return; }

    // Solo se envía lo que cambió (PATCH parcial).
    const body = {};
    if (name.trim() !== customer.name) body.name = name.trim();
    if (normalized !== customer.phone) body.phone = normalized;
    if ((notes.trim() || null) !== (customer.notes || null)) body.notes = notes.trim();
    if (Object.keys(body).length === 0) { onCancel(); return; }

    setSaving(true);
    setError('');
    try {
      const { customer: updated } = await adminUpdateCustomer(customer.id, body);
      onSaved(updated);
    } catch (err) {
      setError(err.status === 409 ? 'Ese teléfono ya es de otro cliente.' : err.message);
      setSaving(false);
    }
  }

  const ids = `customer-${customer.id}`;
  return (
    <form className="customer-form" onSubmit={submit} aria-label={`Editar a ${customer.name}`}>
      <label htmlFor={`${ids}-name`}>
        Nombre
        <input id={`${ids}-name`} className="form-input" value={name} maxLength={100}
          autoComplete="off" onChange={(e) => setName(e.target.value)} required />
      </label>
      <label htmlFor={`${ids}-phone`}>
        Teléfono
        <input id={`${ids}-phone`} className="form-input" type="tel" inputMode="numeric"
          autoComplete="off" value={phone} onChange={(e) => setPhone(e.target.value)} required />
        <span className="customer-form__hint">9 dígitos; el +56 se agrega solo.</span>
      </label>
      <label htmlFor={`${ids}-notes`}>
        Notas
        <textarea id={`${ids}-notes`} className="form-input" rows={2} maxLength={300}
          value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      {error && <p className="auth-modal__error" role="alert" style={{ margin: 0 }}>{error}</p>}
      <div className="customer-form__actions">
        <button type="submit" className="btn btn--primary" disabled={saving}>
          {saving ? 'Guardando…' : 'Guardar'}
        </button>
        <button type="button" className="btn btn--glass" onClick={onCancel} disabled={saving}>
          Cancelar
        </button>
      </div>
    </form>
  );
}
