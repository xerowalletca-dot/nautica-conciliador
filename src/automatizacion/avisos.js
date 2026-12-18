// Avisos programados por Telegram:
//   · Saldos de todas las cuentas con API, a las horas configuradas (por defecto 08:00 y 13:00).
//   · Resumen diario de entradas y salidas por cuenta, para Shadi y administración.
// Cada aviso se registra en el historial para no repetirse el mismo día.
import { loadSettings, addHistory, loadHistory } from '../lib/store.js';
import { capacidades, consultarSaldo, obtenerMovimientos } from '../bancos/conectores.js';
import { TelegramClient, escapeHtml } from '../lib/telegram.js';
import { todayIn, ddmmyyyy } from '../conciliador/reglas.js';
import { formatoBs } from '../conciliador/servicio.js';

let timer = null;
let enviando = false;

function horaLocal(timeZone, ahora = new Date()) {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(ahora);
}

function destinatarios(settings) {
  const ids = [...(settings.telegram.adminChatIds || [])];
  if (settings.telegram.shadiChatId) ids.push(String(settings.telegram.shadiChatId));
  return [...new Set(ids.map(String).filter(Boolean))];
}

async function enviarATodos(settings, texto, extra) {
  if (!settings.telegram.token) return [];
  const tg = new TelegramClient(settings.telegram.token);
  const resultados = [];
  for (const chat of destinatarios(settings)) {
    try {
      await tg.sendMessage(chat, texto, extra);
      resultados.push({ chat, ok: true });
    } catch (err) {
      resultados.push({ chat, ok: false, error: err.message });
    }
  }
  return resultados;
}

export function cuentasConSaldo(settings = loadSettings()) {
  return settings.cuentas.filter((c) => c.activa !== false && capacidades(c.banco).saldo);
}

export function cuentasConMovimientos(settings = loadSettings()) {
  return settings.cuentas.filter((c) => c.activa !== false && capacidades(c.banco).movimientos);
}

/** Texto con los saldos de todas las cuentas. */
export async function textoSaldoGeneral(settings = loadSettings()) {
  const cuentas = cuentasConSaldo(settings);
  if (!cuentas.length) return null;
  const lineas = ['💰 <b>Saldos actuales</b>', `<i>${horaLocal(settings.empresa.zonaHoraria)} · ${ddmmyyyy(todayIn(settings.empresa.zonaHoraria))}</i>`];
  let total = 0;
  for (const c of cuentas) {
    try {
      const saldos = await consultarSaldo(c);
      lineas.push(`\n<b>${escapeHtml(c.alias)}</b>`);
      for (const s of saldos) {
        total += Number(s.saldo) || 0;
        lineas.push(`• ${escapeHtml(s.cuenta)} (${escapeHtml(s.tipo)}): <b>Bs ${formatoBs(s.saldo)}</b>`);
      }
      if (!saldos.length) lineas.push('• Sin cuentas en la respuesta.');
    } catch (err) {
      lineas.push(`\n<b>${escapeHtml(c.alias)}</b>: ⚠️ ${escapeHtml(err.message)}`);
    }
  }
  lineas.push(`\n<b>Total: Bs ${formatoBs(total)}</b>`);
  return lineas.join('\n');
}

/** Envía los saldos a administración y a Shadi. */
export async function enviarSaldos({ disparo = 'manual', ahora = new Date() } = {}) {
  const settings = loadSettings();
  const texto = await textoSaldoGeneral(settings);
  if (!texto) throw new Error('Ninguna cuenta configurada tiene API de saldos.');
  const envios = await enviarATodos(settings, texto);
  addHistory({ tipo: 'saldos', ok: envios.every((e) => e.ok), disparo, hora: horaLocal(settings.empresa.zonaHoraria, ahora), envios });
  return { texto, envios };
}

/** Entradas, salidas y neto por cuenta para un día. */
export async function resumenDelDia(dia, settings = loadSettings()) {
  const cuentas = cuentasConMovimientos(settings);
  const filas = [];
  for (const c of cuentas) {
    try {
      const movs = await obtenerMovimientos(c, dia, dia);
      const entradas = movs.filter((m) => m.amount > 0).reduce((s, m) => s + m.amount, 0);
      const salidas = movs.filter((m) => m.amount < 0).reduce((s, m) => s + m.amount, 0);
      filas.push({ cuenta: c.alias, movimientos: movs.length, entradas, salidas, neto: entradas + salidas, ok: true });
    } catch (err) {
      filas.push({ cuenta: c.alias, movimientos: 0, entradas: 0, salidas: 0, neto: 0, ok: false, error: err.message });
    }
  }
  return filas;
}

export function textoResumen(dia, filas) {
  const lineas = [`📈 <b>Resumen del ${ddmmyyyy(dia)}</b>`, ''];
  let entradas = 0;
  let salidas = 0;
  for (const f of filas) {
    if (!f.ok) {
      lineas.push(`<b>${escapeHtml(f.cuenta)}</b>: ⚠️ ${escapeHtml(f.error)}`);
      continue;
    }
    entradas += f.entradas;
    salidas += f.salidas;
    lineas.push(
      `<b>${escapeHtml(f.cuenta)}</b> · ${f.movimientos} mov`,
      `  🟢 Entradas: <b>Bs ${formatoBs(f.entradas)}</b>`,
      `  🔴 Salidas: <b>Bs ${formatoBs(f.salidas)}</b>`,
      `  Neto: <b>Bs ${formatoBs(f.neto)}</b>`,
    );
  }
  lineas.push('', `<b>Total entradas: Bs ${formatoBs(entradas)}</b>`, `<b>Total salidas: Bs ${formatoBs(salidas)}</b>`, `<b>Neto: Bs ${formatoBs(entradas + salidas)}</b>`);
  return lineas.join('\n');
}

/** Envía el resumen diario a Shadi y administración. */
export async function enviarResumenDiario({ dia, disparo = 'manual', ahora = new Date() } = {}) {
  const settings = loadSettings();
  const objetivo = dia || new Date(Date.parse(`${todayIn(settings.empresa.zonaHoraria, ahora)}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10);
  const filas = await resumenDelDia(objetivo, settings);
  if (!filas.length) throw new Error('Ninguna cuenta configurada tiene API de movimientos.');
  const texto = textoResumen(objetivo, filas);
  const envios = await enviarATodos(settings, texto);
  addHistory({ tipo: 'resumen', ok: envios.every((e) => e.ok), disparo, dia: objetivo, envios });
  return { dia: objetivo, texto, filas, envios };
}

function yaEnviado(tipo, clave) {
  return loadHistory().some((h) => h.tipo === tipo && h.disparo === 'programado' && h[clave.tipo] === clave.valor);
}

/** Revisa cada minuto si toca enviar saldos o el resumen. */
export function iniciarAvisos() {
  if (timer) clearInterval(timer);
  timer = setInterval(async () => {
    if (enviando) return;
    const settings = loadSettings();
    const auto = settings.automatizacion || {};
    const tz = settings.empresa.zonaHoraria;
    const ahora = new Date();
    const hoy = todayIn(tz, ahora);
    const hora = horaLocal(tz, ahora);
    enviando = true;
    try {
      if (auto.saldosActivo && (auto.saldosHoras || []).includes(hora) && !yaEnviado('saldos', { tipo: 'hora', valor: `${hoy} ${hora}` })) {
        console.log(`[avisos] Saldos ${hoy} ${hora}`);
        await enviarSaldos({ disparo: 'programado', ahora });
      }
      if (auto.resumenActivo && hora === (auto.resumenHora || '18:00') && !yaEnviado('resumen', { tipo: 'dia', valor: hoy })) {
        console.log(`[avisos] Resumen ${hoy}`);
        await enviarResumenDiario({ disparo: 'programado', ahora });
      }
    } catch (err) {
      console.error('[avisos]', err.message);
    } finally {
      enviando = false;
    }
  }, 60 * 1000);
  timer.unref?.();
}

export function estadoAvisos() {
  const settings = loadSettings();
  const auto = settings.automatizacion || {};
  const historial = loadHistory();
  return {
    saldosActivo: Boolean(auto.saldosActivo),
    saldosHoras: auto.saldosHoras || [],
    resumenActivo: Boolean(auto.resumenActivo),
    resumenHora: auto.resumenHora || '18:00',
    shadi: Boolean(settings.telegram.shadiChatId),
    ultimoSaldos: historial.find((h) => h.tipo === 'saldos') || null,
    ultimoResumen: historial.find((h) => h.tipo === 'resumen') || null,
  };
}
