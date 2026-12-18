// Bot de Telegram para administración.
//  · Recibe el estado de cuenta (Excel/CSV/TXT) → responde con un Excel por día listo para Odoo.
//  · Botón "Subir a Odoo" para cargar los días cerrados directamente.
//  · Órdenes de pago: /pagar, /pagos, /coe, /estado, /aprobar, /rechazar, /encender, /apagar.
//  · Solo atiende a los chats autorizados en Ajustes → Telegram.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TelegramClient, escapeHtml } from '../lib/telegram.js';
import { loadSettings, saveSettings } from '../lib/store.js';
import { DATA_DIR } from '../lib/paths.js';
import { analizar, analizarDesdeBanco, excelDe, subirAOdoo, resumenTexto, obtenerAnalisis } from '../conciliador/servicio.js';
import { textoSaldos, textoMovimientos, rangoExtracto, intencion, AYUDA_CONSULTAS } from './consultas.js';
import { ejecutarSincronizacion } from '../automatizacion/diaria.js';
import { norm } from '../conciliador/parser.js';
import { bancoPorCodigo } from '../bancos/catalogo.js';
import { verificarPago, leerComandoPago } from '../cobranza/verificador.js';
import { crearOrden, aprobarOrden, rechazarOrden, entregarCOE, leerComandoPagar, listarOrdenes, textoOrden, marcarPagadaManual, reintentarOrden, estadoWorker } from '../pagos/ordenes.js';

let estado = { activo: false, usuario: null, error: null, desde: null };
let ciclo = 0; // cambia en cada reinicio para cortar el bucle anterior
const pendientes = new Map(); // archivos esperando que el usuario elija la cuenta

export function estadoBot() {
  return { ...estado };
}

export function detenerBot() {
  ciclo++;
  estado = { activo: false, usuario: null, error: null, desde: null };
}

export async function reiniciarBot() {
  detenerBot();
  const settings = loadSettings();
  if (!settings.telegram.enabled || !settings.telegram.token) return estadoBot();
  const miCiclo = ciclo;
  const tg = new TelegramClient(settings.telegram.token);
  try {
    const me = await tg.getMe();
    estado = { activo: true, usuario: me.username, error: null, desde: new Date().toISOString() };
  } catch (err) {
    estado = { activo: false, usuario: null, error: err.message, desde: null };
    return estadoBot();
  }
  bucle(tg, miCiclo);
  return estadoBot();
}

async function bucle(tg, miCiclo) {
  let offset = 0;
  while (miCiclo === ciclo) {
    try {
      const updates = await tg.getUpdates(offset, 25);
      for (const u of updates) {
        offset = u.update_id + 1;
        if (miCiclo !== ciclo) return;
        manejar(tg, u).catch((err) => console.error('[bot] error manejando update:', err.message));
      }
    } catch (err) {
      if (miCiclo !== ciclo) return;
      console.error('[bot]', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

function autorizado(chatId) {
  const s = loadSettings();
  const admins = (s.telegram.adminChatIds || []).map(String);
  const ordenantes = (s.pagos?.ordenantes || []).map(String);
  return { admin: admins.includes(String(chatId)), ordenante: ordenantes.includes(String(chatId)) };
}

async function manejar(tg, u) {
  const q = u.callback_query;
  if (q) return manejarCallback(tg, q);
  const msg = u.message;
  if (!msg) return;
  const chatId = String(msg.chat.id);
  const texto = (msg.text || '').trim();
  const { admin, ordenante } = autorizado(chatId);
  if (!admin && !ordenante) {
    if (/^\/id\b/.test(texto)) return tg.sendMessage(chatId, `Tu chat ID es <code>${chatId}</code>.`);
    return tg.sendMessage(chatId, `⛔ Este chat no está autorizado. Tu ID es <code>${chatId}</code>.`);
  }
  const quien = msg.from?.username ? `@${msg.from.username}` : msg.from?.first_name || chatId;

  if (/^\/(start|ayuda|help)\b/i.test(texto)) {
    return tg.sendMessage(chatId, [
      '🧾 <b>Conciliador Náutica</b>',
      '',
      '📄 Envía el estado de cuenta (Excel, CSV o TXT) y te devuelvo un Excel por día para Odoo.',
      AYUDA_CONSULTAS,
      '💸 /pagar CÉDULA CUENTA MONTO CONCEPTO — pedir un pago (Banesco)',
      '📋 /pagos — órdenes abiertas · 🔐 /coe CLAVE — clave de operaciones especiales',
      '📊 /estado — resumen de órdenes y del worker',
      '👍 /aprobar NÚMERO · 🚫 /rechazar NÚMERO',
      '🟢 /encender · 🔴 /apagar — pago automático',
      '',
      '/cuentas — cuentas configuradas',
      '/id — ID de este chat',
    ].join('\n'));
  }

  if (/^\/id\b/i.test(texto)) return tg.sendMessage(chatId, `Tu chat ID es <code>${chatId}</code>.`);

  if (/^\/cuentas\b/i.test(texto)) {
    const s = loadSettings();
    const lista = s.cuentas.map((c) => `• <b>${escapeHtml(c.alias)}</b> — ${escapeHtml(c.banco)} (${c.modo})`);
    return tg.sendMessage(chatId, lista.length ? lista.join('\n') : 'No hay cuentas configuradas.');
  }

  if (/^\/coe\b/i.test(texto)) {
    if (!admin) return tg.sendMessage(chatId, '⛔ Solo administración puede enviar la clave.');
    try {
      entregarCOE(texto.split(/\s+/)[1]);
      return tg.sendMessage(chatId, '🔐 Clave recibida. El pago continúa.');
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
  }

  if (/^\/pagar\b/i.test(texto)) {
    if (!admin && !ordenante) return tg.sendMessage(chatId, '⛔ No autorizado para pedir pagos.');
    try {
      const datos = leerComandoPagar(texto);
      const o = await crearOrden(datos, { solicitante: quien, chatOrigen: chatId });
      return tg.sendMessage(chatId, `🆕 Orden #${o.numero} creada. Queda pendiente de aprobación de administración.`);
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
  }

  if (/^\/pagos\b/i.test(texto) && (admin || ordenante)) {
    const abiertas = listarOrdenes().filter((o) => !['PAGADA', 'RECHAZADA'].includes(o.estado)).slice(-10);
    return tg.sendMessage(chatId, abiertas.length ? abiertas.map(textoOrden).join('\n\n') : 'No hay órdenes de pago abiertas.');
  }
  if (/^\/(estado|estatus)\b/i.test(texto) && admin) {
    const todas = listarOrdenes();
    const cuenta = (e) => todas.filter((o) => o.estado === e).length;
    const w = estadoWorker();
    return tg.sendMessage(chatId, [
      '📊 <b>Estado del conciliador</b>',
      `Por aprobar: <b>${cuenta('POR_APROBAR')}</b> · Aprobadas: <b>${cuenta('APROBADA')}</b> · Procesando: <b>${cuenta('PROCESANDO')}</b>`,
      `Pagadas: <b>${cuenta('PAGADA')}</b> · En revisión: <b>${cuenta('REVISION')}</b> · Pago incierto: <b>${cuenta('PAGO_INCIERTO')}</b>`,
      `Pago automático: <b>${loadSettings().pagos?.activo ? 'encendido' : 'apagado'}</b> · Navegador: <b>${w.navegador ? 'abierto' : 'cerrado'}</b>`,
    ].join('\n'));
  }
  if (/^\/(encender|on)\b/i.test(texto) && admin) {
    const s = loadSettings();
    s.pagos = { ...(s.pagos || {}), activo: true };
    saveSettings(s);
    return tg.sendMessage(chatId, '🟢 Pago automático <b>encendido</b>.');
  }
  if (/^\/(apagar|off)\b/i.test(texto) && admin) {
    const s = loadSettings();
    s.pagos = { ...(s.pagos || {}), activo: false };
    saveSettings(s);
    return tg.sendMessage(chatId, '🔴 Pago automático <b>apagado</b>.');
  }
  if (/^\/aprobar\b/i.test(texto) && admin) {
    const id = texto.split(/\s+/)[1];
    if (!id) return tg.sendMessage(chatId, 'Uso: <code>/aprobar NÚMERO</code>');
    try {
      const o = await aprobarOrden(id, quien);
      return tg.sendMessage(chatId, `👍 Orden #${o.numero} aprobada.`);
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
  }
  if (/^\/rechazar\b/i.test(texto) && admin) {
    const id = texto.split(/\s+/)[1];
    if (!id) return tg.sendMessage(chatId, 'Uso: <code>/rechazar NÚMERO</code>');
    try {
      const o = await rechazarOrden(id, quien);
      return tg.sendMessage(chatId, `🚫 Orden #${o.numero} rechazada.`);
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
  }

  if (/^\/verificar\b/i.test(texto)) {
    try {
      const datos = leerComandoPago(texto);
      const r = await verificarPago(datos);
      return tg.sendMessage(chatId, r.texto || JSON.stringify(r));
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
  }

  if (/^\/saldos\b/i.test(texto)) {
    try {
      return tg.sendMessage(chatId, await textoSaldos());
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
  }

  if (/^\/movimientos\b/i.test(texto)) {
    try {
      return tg.sendMessage(chatId, await textoMovimientos(texto));
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
  }

  if (/^\/sincronizar\b/i.test(texto) && admin) {
    try {
      const r = await ejecutarSincronizacion({ disparo: 'telegram' });
      return tg.sendMessage(chatId, `🔄 Sincronización terminada: ${r.resultados?.length || 0} cuenta(s).`);
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
  }

  if (msg.document) {
    const doc = msg.document;
    const nombre = doc.file_name || 'estado_cuenta';
    const buffer = await tg.downloadFile(doc.file_id);
    const dir = path.join(DATA_DIR, 'entradas');
    fs.mkdirSync(dir, { recursive: true });
    const archivo = path.join(dir, `${Date.now()}_${nombre}`);
    fs.writeFileSync(archivo, buffer);
    const s = loadSettings();
    if (s.cuentas.length === 1) {
      const r = await analizar({ cuentaId: s.cuentas[0].id, texto: buffer.toString('utf8'), nombreArchivo: nombre });
      return tg.sendMessage(chatId, resumenTexto(r));
    }
    pendientes.set(chatId, { archivo, nombre });
    const botones = s.cuentas.map((c) => [{ text: c.alias, callback_data: `cuenta:${c.id}` }]);
    return tg.sendMessage(chatId, `¿De qué cuenta es <b>${escapeHtml(nombre)}</b>?`, { reply_markup: { inline_keyboard: botones } });
  }

  if (msg.photo?.length) {
    const foto = msg.photo[msg.photo.length - 1];
    const buffer = await tg.downloadFile(foto.file_id);
    const dir = path.join(DATA_DIR, 'solicitudes');
    fs.mkdirSync(dir, { recursive: true });
    const nombre = `solicitud_${Date.now()}.jpg`;
    fs.writeFileSync(path.join(dir, nombre), buffer);
    return tg.sendMessage(
      chatId,
      `📎 Comprobante recibido y guardado (<code>${escapeHtml(nombre)}</code>).\nPara pagarlo: <code>/pagar CÉDULA CUENTA MONTO CONCEPTO</code>`,
    );
  }
}

async function manejarCallback(tg, q) {
  const chatId = String(q.message?.chat?.id || q.from?.id);
  const { admin } = autorizado(chatId);
  const [tipo, a, b] = String(q.data || '').split(':');

  if (tipo === 'cuenta') {
    const p = pendientes.get(chatId);
    if (!p) return tg.answerCallback(q.id, 'Ese archivo ya no está disponible');
    pendientes.delete(chatId);
    await tg.answerCallback(q.id, 'Procesando');
    const r = await analizar({ cuentaId: a, texto: fs.readFileSync(p.archivo, 'utf8'), nombreArchivo: p.nombre });
    return tg.sendMessage(chatId, resumenTexto(r));
  }

  if (tipo === 'odoo') {
    if (!admin) return tg.answerCallback(q.id, 'Solo administración');
    await tg.answerCallback(q.id, 'Subiendo a Odoo');
    try {
      const r = await subirAOdoo(a);
      return tg.sendMessage(chatId, `✅ Subido a Odoo: ${r.asientos || 0} asiento(s).`);
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
  }

  if (tipo === 'pago') {
    if (!admin) return tg.answerCallback(q.id, 'Solo administración');
    const quien = q.from?.username ? `@${q.from.username}` : q.from?.first_name || 'admin';
    try {
      if (a === 'ok') {
        await tg.answerCallback(q.id, 'Aprobada');
        await aprobarOrden(b, quien);
      } else if (a === 'pagada') {
        await tg.answerCallback(q.id, 'Marcada como pagada');
        await marcarPagadaManual(b, quien);
      } else if (a === 'reintentar') {
        await tg.answerCallback(q.id, 'Reintentando');
        reintentarOrden(b, quien);
      } else {
        await tg.answerCallback(q.id, 'Rechazada');
        await rechazarOrden(b, quien);
      }
    } catch (err) {
      return tg.sendMessage(chatId, `❌ ${escapeHtml(err.message)}`);
    }
    return null;
  }

  return tg.answerCallback(q.id, 'Acción no reconocida');
}
