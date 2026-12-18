// Tasa oficial BCV del día. Se consulta una vez al día y se guarda en memoria y en disco,
// para que un fallo del sitio del BCV no detenga los pagos ni los resúmenes.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../lib/paths.js';
import { loadSettings } from '../lib/store.js';

const ARCHIVO = path.join(DATA_DIR, 'tasa_bcv.json');
const URL_BCV = 'https://www.bcv.org.ve/';
// El sitio del BCV tiene la cadena de certificados rota (UNABLE_TO_VERIFY_LEAF_SIGNATURE),
// así que se usa una API pública que replica la tasa oficial como respaldo.
const URL_DOLARAPI = 'https://ve.dolarapi.com/v1/dolares/oficial';

let memoria = null;

function leerDisco() {
  try {
    return JSON.parse(fs.readFileSync(ARCHIVO, 'utf8'));
  } catch {
    return null;
  }
}

function guardarDisco(datos) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${ARCHIVO}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(datos));
  fs.renameSync(tmp, ARCHIVO);
}

/** Convierte "36,5872" o "36.5872" a número. */
export function numeroVenezolano(texto) {
  const limpio = String(texto ?? '').replace(/[^\d.,-]/g, '').trim();
  if (!limpio) return null;
  const normal = limpio.includes(',') ? limpio.replace(/\./g, '').replace(',', '.') : limpio;
  const n = Number(normal);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Extrae el valor del dólar del HTML del BCV. */
export function parsearTasaBCV(html) {
  const bloque = String(html).match(/id=["']dolar["'][\s\S]{0,600}?<strong[^>]*>([\s\S]*?)<\/strong>/i);
  const valor = bloque ? numeroVenezolano(bloque[1].replace(/<[^>]*>/g, '')) : null;
  if (valor) return valor;
  const suelto = String(html).match(/d[oó]lar[\s\S]{0,300}?<strong[^>]*>([\s\S]*?)<\/strong>/i);
  return suelto ? numeroVenezolano(suelto[1].replace(/<[^>]*>/g, '')) : null;
}

/** Extrae la tasa del JSON de dolarapi (respaldo del BCV). */
export function parsearDolarApi(json) {
  const n = Number(json?.promedio);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function consultarBCV(fetchImpl) {
  const res = await fetchImpl(URL_BCV, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`El BCV respondió HTTP ${res.status}.`);
  const tasa = parsearTasaBCV(await res.text());
  if (!tasa) throw new Error('No se pudo leer la tasa del dólar en la página del BCV.');
  return tasa;
}

async function consultarDolarApi(fetchImpl) {
  const res = await fetchImpl(URL_DOLARAPI, { signal: AbortSignal.timeout(20000), headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`dolarapi respondió HTTP ${res.status}.`);
  const tasa = parsearDolarApi(await res.json());
  if (!tasa) throw new Error('dolarapi no devolvió una tasa válida.');
  return tasa;
}

/**
 * Tasa BCV vigente. Orden de preferencia:
 *   1. Tasa fijada a mano en Ajustes (para cuando ninguna fuente responde).
 *   2. La del día ya consultada.
 *   3. Sitio del BCV y, si falla, la API pública que replica la tasa oficial.
 * @returns {{ tasa: number, fecha: string, fuente: 'ajustes'|'cache'|'bcv'|'dolarapi' }}
 */
export async function tasaBCV({ fetchImpl = fetch, ahora = new Date(), forzar = false } = {}) {
  const settings = loadSettings();
  const manual = Number(settings.empresa?.tasaBCVManual) || 0;
  if (manual > 0) return { tasa: manual, fecha: new Date(ahora).toISOString().slice(0, 10), fuente: 'ajustes' };

  const hoy = new Date(ahora).toISOString().slice(0, 10);
  if (!forzar && memoria?.fecha === hoy) return { ...memoria, fuente: 'cache' };

  const disco = leerDisco();
  if (!forzar && disco?.fecha === hoy && disco.tasa > 0) {
    memoria = { tasa: disco.tasa, fecha: disco.fecha };
    return { ...memoria, fuente: 'cache' };
  }

  const errores = [];
  for (const [fuente, consultar] of [['bcv', consultarBCV], ['dolarapi', consultarDolarApi]]) {
    try {
      const tasa = await consultar(fetchImpl);
      memoria = { tasa, fecha: hoy };
      guardarDisco({ ...memoria, fuente, consultado: new Date(ahora).toISOString() });
      return { ...memoria, fuente };
    } catch (err) {
      errores.push(`${fuente}: ${err.message}`);
    }
  }
  throw new Error(`No se pudo obtener la tasa BCV (${errores.join(' · ')}).`);
}

/** Última tasa conocida, sin consultar la red (para textos y respaldos). */
export function tasaConocida() {
  if (memoria) return memoria;
  const disco = leerDisco();
  return disco?.tasa > 0 ? { tasa: disco.tasa, fecha: disco.fecha } : null;
}

export function limpiarCacheTasa() {
  memoria = null;
}
