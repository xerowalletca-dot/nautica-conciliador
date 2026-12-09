// Órdenes de pago: solicitud → aprobación de administración → pago automático en BanescOnline → comprobante.
//
// Estados: POR_APROBAR → APROBADA → PROCESANDO → PAGADA
//                     ↘ RECHAZADA          ↘ REVISION (falló: NO se reintenta solo, igual que en el bot)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from '../lib/paths.js';
import { loadSettings } from '../lib/store.js';
import { parseAmount } from '../conciliador/parser.js';
import { OdooClient } from '../lib/odoo.js';
import { TelegramClient, escapeHtml } from '../lib/telegram.js';
import { crearWorkerBanesco, separarCedula } from './banesco_web.js';

const ARCHIVO = path.join(DATA_DIR, 'ordenes_pago.json');
export const COMPROBANTES_DIR = path.join(DATA_DIR, 'comprobantes');
export const SESION_DIR = path.join(DATA_DIR, 'sesion_banesco');

// ---------------- almacenamiento ----------------

export function listarOrdenes() {
  try {
    return JSON.parse(fs.readFileSync(ARCHIVO, 'utf8'));
  } catch {
    return [];
  }
}

function guardar(lista) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(`${ARCHIVO}.tmp`, JSON.stringify(lista, null, 2));
  fs.renameSync(`${ARCHIVO}.tmp`, ARCHIVO);
}

export function obtenerOrden(id) {
  const o = listarOrdenes().find((x) => x.id === id || x.numero === Number(id));
  if (!o) throw new Error(`No existe la orden ${id}.`);
  return o;
}

function actualizar(id, cambios, evento, por) {
  const lista = listarOrdenes();
  const o = lista.find((x) => x.id === id);
  if (!o) throw new Error(`No existe la orden ${id}.`);
  Object.assign(o, cambios);
  o.historial.push({ fecha: new Date().toISOString(), evento, por: por || 'sistema' });
  guardar(lista);
  return o;
}

// ---------------- validación ----------------

export function validarDatos({ cedula, cuenta, monto, concepto }, ajustes = loadSettings().pagos || {}) {
  const { tipo, digitos } = separarCedula(cedula);
  if (!/^[VEJGP]$/.test(tipo) || digitos.length < 6 || digitos.length > 10) {
    throw new Error(`Cédula/RIF inválido: "${cedula}". Ej: V12345678 o J123456789.`);
  }
  const c = String(cuenta || '').replace(/\D/g, '');
  if (c.length !== 20) throw new Error(`La cuenta debe tener 20 dígitos (llegaron ${c.length}).`);
  if (!c.startsWith('0134')) {
    throw new Error('Por ahora el pago automático es solo a cuentas Banesco (0134). Para otros bancos falta el flujo interbancario.');
  }
  const m = typeof monto === 'number' ? monto : parseAmount(monto);
  if (!m || m <= 0) throw new Error(`Monto inválido: "${monto}".`);
  const limite = Number(ajustes.limitePorOrden) || 0;
  if (limite && m > limite) throw new Error(`El monto supera el límite por orden configurado (Bs ${limite}).`);
  const con = String(concepto || '').trim();
  if (!con) throw new Error('Indica el concepto del pago (para qué es).');
  return { cedula: `${tipo}${digitos}`, cuenta: c, monto: Math.round(m * 100) / 100, concepto: con.slice(0, 120) };
}

/** Busca el beneficiario en Odoo por cédula/RIF (no por nombre: hay homónimos). */
export async function buscarBeneficiario(cedula) {
  const s = loadSettings();
  if (!s.odoo?.url || !s.odoo?.secret) return { consultado: false, nombres: [] };
  try {
    const digitos = cedula.replace(/\D/g, '');
    const odoo = new OdooClient(s.odoo, { timeoutMs: 15000 });
    const r = await odoo.call('res.partner', 'search_read', [[['vat', 'ilike', digitos]]], { fields: ['name', 'vat'], limit: 5 });
    return { consultado: true, nombres: r.map((p) => `${p.name} (${p.vat})`) };
  } catch (err) {
    return { consultado: false, nombres: [], error: err.message };
  }
}

// ---------------- notificaciones ----------------

function tg() {
  const s = loadSettings();
  return s.telegram?.token ? { cli: new TelegramClient(s.telegram.token), admins: s.telegram.adminChatIds || [] } : null;
}

const fmt = (n) => new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);

export function textoOrden(o) {
  const ben = o.beneficiario?.consultado
    ? o.beneficiario.nombres.length
      ? `✅ En Odoo: ${escapeHtml(o.beneficiario.nombres.join(' · '))}`
      : '⚠️ <b>Esa cédula/RIF NO está en Odoo</b>'
    : '';
  return [
    `💸 <b>Orden de pago #${o.numero}</b> · ${o.estado}`,
    `Beneficiario: <code>${escapeHtml(o.cedula)}</code>`,
    `Cuenta: <code>${escapeHtml(o.cuenta)}</code>`,
    `Monto: <b>Bs ${fmt(o.monto)}</b>`,
    `Concepto: ${escapeHtml(o.concepto)}`,
    `Solicitado por: ${escapeHtml(o.solicitante)}`,
    ben,
  ]
    .filter(Boolean)
    .join('\n');
}

async function avisar(o, texto, { botones = false, foto = null } = {}) {
  const t = tg();
  if (!t) return;
  const destinos = [...new Set([...t.admins.map(String), o.chatOrigen ? String(o.chatOrigen) : null].filter(Boolean))];
  for (const chat of destinos) {
    const esAdmin = t.admins.map(String).includes(chat);
    const extra = botones && esAdmin
      ? { reply_markup: { inline_keyboard: [[{ text: '✅ Aprobar y pagar', callback_data: `pago:ok:${o.id}` }, { text: '❌ Rechazar', callback_data: `pago:no:${o.id}` }]] } }
      : {};
    try {
      if (foto && fs.existsSync(foto)) await t.cli.sendPhoto(chat, fs.readFileSync(foto), path.basename(foto), texto);
      else await t.cli.sendMessage(chat, texto, extra);
    } catch (err) {
      console.error('[pagos] Telegram:', err.message);
    }
  }
}

// ---------------- flujo ----------------

export async function crearOrden(datos, { solicitante = 'panel', chatOrigen = null } = {}) {
  const ajustes = loadSettings().pagos || {};
  const v = validarDatos(datos, ajustes);
  const beneficiario = await buscarBeneficiario(v.cedula);
  const lista = listarOrdenes();
  // Evita la misma orden dos veces seguidas (doble envío por error)
  const hace10min = Date.now() - 10 * 60 * 1000;
  const repetida = lista.find((x) => x.cuenta === v.cuenta && x.monto === v.monto && !['RECHAZADA'].includes(x.estado) && Date.parse(x.creada) > hace10min);
  if (repetida && !datos.forzar) {
    throw new Error(`Ya existe la orden #${repetida.numero} igual (misma cuenta y monto) creada hace menos de 10 minutos.`);
  }
  const o = {
    id: crypto.randomUUID(),
    numero: (lista.reduce((m, x) => Math.max(m, x.numero || 0), 0) || 0) + 1,
    creada: new Date().toISOString(),
    ...v,
    beneficiario,
    solicitante,
    chatOrigen,
    estado: 'POR_APROBAR',
    historial: [{ fecha: new Date().toISOString(), evento: 'creada', por: solicitante }],
  };
  lista.push(o);
  guardar(lista);
  await avisar(o, `🆕 ${textoOrden(o)}\n\n¿Aprobar este pago?`, { botones: true });
  return o;
}

export async function aprobarOrden(id, por) {
  const o = obtenerOrden(id);
  if (o.estado !== 'POR_APROBAR') throw new Error(`La orden #${o.numero} está ${o.estado}; no se puede aprobar.`);
  const a = actualizar(o.id, { estado: 'APROBADA', aprobadaPor: por }, 'aprobada', por);
  await avisar(a, `👍 Orden #${a.numero} aprobada por ${escapeHtml(por)}. ${loadSettings().pagos?.activo ? 'Se pagará en breve.' : '⚠️ El pago automático está APAGADO (Ajustes → Pagos).'}`);
  procesarCola().catch(() => {});
  return a;
}

export async function rechazarOrden(id, por, motivo = '') {
  const o = obtenerOrden(id);
  if (!['POR_APROBAR', 'APROBADA', 'REVISION'].includes(o.estado)) throw new Error(`La orden #${o.numero} está ${o.estado}; no se puede rechazar.`);
  const r = actualizar(o.id, { estado: 'RECHAZADA', motivo }, `rechazada${motivo ? `: ${motivo}` : ''}`, por);
  await avisar(r, `🚫 Orden #${r.numero} rechazada por ${escapeHtml(por)}${motivo ? `: ${escapeHtml(motivo)}` : ''}.`);
  return r;
}

/** Marca como pagada a mano (cuando se resolvió fuera del sistema tras una REVISION). */
export function marcarPagadaManual(id, por) {
  const o = obtenerOrden(id);
  if (o.estado !== 'REVISION') throw new Error('Solo se marcan a mano las órdenes en REVISION.');
  return actualizar(o.id, { estado: 'PAGADA', manual: true }, 'marcada pagada manualmente', por);
}

// ---------------- COE (Clave de Operaciones Especiales) ----------------

let esperaCOE = null; // { resolver, rechazar, ordenId }

export function estadoCOE() {
  return esperaCOE ? { esperando: true, ordenId: esperaCOE.ordenId } : { esperando: false };
}

export function entregarCOE(clave) {
  const c = String(clave || '').replace(/\D/g, '');
  if (c.length < 4 || c.length > 10) throw new Error('La Clave de Operaciones Especiales debe ser numérica (6 a 8 dígitos).');
  if (!esperaCOE) throw new Error('No hay ningún pago esperando la clave en este momento.');
  esperaCOE.resolver(c);
  esperaCOE = null;
  return true;
}

function pedirCOE(orden) {
  return new Promise((resolver, rechazar) => {
    esperaCOE = { resolver, rechazar, ordenId: orden.id };
    avisar(orden, `🔐 Pagando la orden #${orden.numero}: envía la <b>Clave de Operaciones Especiales</b> de Banesco con\n<code>/coe 12345678</code>\n(o en el panel → Pagos). Tienes 10 minutos.`);
    setTimeout(() => {
      if (esperaCOE?.ordenId === orden.id) {
        esperaCOE = null;
        rechazar(new Error('No se recibió la Clave de Operaciones Especiales en 10 minutos.'));
      }
    }, 10 * 60 * 1000).unref();
  });
}

// ---------------- worker ----------------

let worker = null;
let firmaWorker = '';
let fabricaWorker = null;
let procesando = false;

function obtenerWorker(fabrica = crearWorkerBanesco) {
  const p = loadSettings().pagos || {};
  const firma = JSON.stringify([p.usuario, p.password, p.chromePath, p.headless, p.urlLogin]);
  if (!worker || firma !== firmaWorker || fabrica !== fabricaWorker) {
    worker?.cerrar().catch(() => {});
    worker = fabrica({
      usuario: p.usuario,
      clave: p.password,
      chromePath: p.chromePath || undefined,
      headless: Boolean(p.headless),
      urlLogin: p.urlLogin || undefined,
      sesionDir: SESION_DIR,
      comprobantesDir: COMPROBANTES_DIR,
      pedirCOE,
    });
    firmaWorker = firma;
    fabricaWorker = fabrica;
  }
  return worker;
}

export function estadoWorker() {
  return { ...(worker?.estado() || { navegador: false, ocupado: false, coeEnMemoria: false }), procesando, coe: estadoCOE() };
}

export async function abrirSesionBanesco() {
  return obtenerWorker().iniciarSesion();
}

/** Toma la siguiente orden APROBADA y la paga. Una a la vez. */
export async function procesarCola({ fabrica } = {}) {
  const p = loadSettings().pagos || {};
  if (!p.activo || procesando) return null;
  const o = listarOrdenes().find((x) => x.estado === 'APROBADA');
  if (!o) return null;
  procesando = true;
  actualizar(o.id, { estado: 'PROCESANDO' }, 'pago iniciado');
  try {
    const w = obtenerWorker(fabrica);
    const r = await w.pagar({ id: o.id, cedula: o.cedula, cuenta: o.cuenta, monto: o.monto, concepto: o.concepto, cuentaOrigen: p.cuentaOrigen });
    const pagada = actualizar(o.id, { estado: 'PAGADA', pagada: new Date().toISOString(), comprobante: r.rutaComprobante || null }, 'pagada');
    await avisar(pagada, `✅ <b>Pago realizado</b> · orden #${pagada.numero}\n${textoOrden(pagada)}`, { foto: r.rutaComprobante });
    return pagada;
  } catch (err) {
    const rev = actualizar(o.id, { estado: 'REVISION', error: err.message }, `error: ${err.message}`);
    await avisar(rev, `⚠️ <b>Orden #${rev.numero} en REVISIÓN</b>\n${escapeHtml(err.message)}\n\nRevisa en BanescOnline si el débito se hizo ANTES de volver a intentarlo.`);
    return rev;
  } finally {
    procesando = false;
  }
}

/** Reintento manual tras revisar en el banco que el pago NO salió. */
export function reintentarOrden(id, por) {
  const o = obtenerOrden(id);
  if (o.estado !== 'REVISION') throw new Error('Solo se reintentan órdenes en REVISION.');
  const a = actualizar(o.id, { estado: 'APROBADA', error: null }, 'reintento autorizado', por);
  procesarCola().catch(() => {});
  return a;
}

let timer = null;
let keepAlive = null;
export function iniciarProcesadorPagos() {
  clearInterval(timer);
  clearInterval(keepAlive);
  timer = setInterval(() => procesarCola().catch((e) => console.error('[pagos]', e.message)), 5000);
  keepAlive = setInterval(() => worker?.mantenerSesionViva().catch(() => {}), 3 * 60 * 1000);
  timer.unref();
  keepAlive.unref();
}

/** Lee "/pagar CEDULA CUENTA MONTO CONCEPTO…" */
export function leerComandoPagar(texto) {
  const p = String(texto).trim().split(/\s+/).slice(1);
  if (p.length < 4) {
    throw new Error('Formato: /pagar CÉDULA CUENTA MONTO CONCEPTO\nEj: /pagar V12345678 01340000000000000000 1500,00 Pago factura 123');
  }
  const [cedula, cuenta, monto, ...concepto] = p;
  return { cedula, cuenta, monto, concepto: concepto.join(' ') };
}
