import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'conciliador-avisos-'));
process.env.APP_SECRET = 'clave-de-prueba';

const store = await import('../src/lib/store.js');
const bcv = await import('../src/bancos/bcv.js');
const avisos = await import('../src/automatizacion/avisos.js');

test('tasa BCV: lee el valor del bloque dolar', () => {
  const html = '<div id="dolar"><span>Dólar</span><strong> 887,3020 </strong></div>';
  assert.equal(bcv.parsearTasaBCV(html), 887.302);
  assert.equal(bcv.parsearTasaBCV('<div id="euro"><strong>1.000,00</strong></div>'), null);
  assert.equal(bcv.numeroVenezolano('1.234,56'), 1234.56);
  assert.equal(bcv.numeroVenezolano('36.5872'), 36.5872);
  assert.equal(bcv.numeroVenezolano(''), null);
});

test('tasa BCV: usa la tasa fijada en ajustes sin consultar la red', async () => {
  const s = store.loadSettings();
  s.empresa.tasaBCVManual = 500;
  store.saveSettings(s);
  const r = await bcv.tasaBCV({ fetchImpl: () => assert.fail('no debe consultar la red') });
  assert.equal(r.tasa, 500);
  assert.equal(r.fuente, 'ajustes');
  s.empresa.tasaBCVManual = 0;
  store.saveSettings(s);
});

test('tasa BCV: consulta una vez y luego usa la caché del día', async () => {
  bcv.limpiarCacheTasa();
  let llamadas = 0;
  const fetchImpl = async () => {
    llamadas += 1;
    return { ok: true, text: async () => '<div id="dolar"><strong>887,3020</strong></div>' };
  };
  const a = await bcv.tasaBCV({ fetchImpl });
  assert.equal(a.tasa, 887.302);
  assert.equal(a.fuente, 'bcv');
  const b = await bcv.tasaBCV({ fetchImpl });
  assert.equal(b.fuente, 'cache');
  assert.equal(llamadas, 1);
});

test('tasa BCV: si el sitio falla, el error es claro', async () => {
  bcv.limpiarCacheTasa();
  await assert.rejects(bcv.tasaBCV({ forzar: true, fetchImpl: async () => ({ ok: false, status: 503 }) }), /No se pudo obtener la tasa BCV/);
  await assert.rejects(bcv.tasaBCV({ forzar: true, fetchImpl: async () => ({ ok: true, text: async () => '<html></html>' }) }), /No se pudo leer la tasa/);
});

test('tasa BCV: si el BCV no responde, usa dolarapi', async () => {
  bcv.limpiarCacheTasa();
  const fetchImpl = async (url) => {
    if (String(url).includes('bcv.org.ve')) throw new Error('certificado inválido');
    return { ok: true, json: async () => ({ promedio: 939.9151, fuente: 'oficial' }) };
  };
  const r = await bcv.tasaBCV({ forzar: true, fetchImpl });
  assert.equal(r.tasa, 939.9151);
  assert.equal(r.fuente, 'dolarapi');
  assert.equal(bcv.parsearDolarApi({ promedio: 0 }), null);
});

test('resumen: suma entradas, salidas y neto por cuenta', () => {
  const texto = avisos.textoResumen('2026-10-21', [
    { cuenta: 'BANESCO', movimientos: 3, entradas: 1000, salidas: -400, neto: 600, ok: true },
    { cuenta: 'BDV', movimientos: 0, entradas: 0, salidas: 0, neto: 0, ok: false, error: 'sin API' },
  ]);
  assert.match(texto, /21\/10\/2026/);
  assert.match(texto, /BANESCO/);
  assert.match(texto, /Total entradas/);
  assert.match(texto, /sin API/);
});

test('avisos: estado refleja la configuración y el chat de Shadi', () => {
  const s = store.loadSettings();
  s.automatizacion.saldosActivo = true;
  s.automatizacion.saldosHoras = ['08:00', '13:00'];
  s.telegram.shadiChatId = '123456';
  store.saveSettings(s);
  const e = avisos.estadoAvisos();
  assert.equal(e.saldosActivo, true);
  assert.deepEqual(e.saldosHoras, ['08:00', '13:00']);
  assert.equal(e.shadi, true);
});

test('avisos: sin cuentas con API no se envía nada', async () => {
  await assert.rejects(avisos.enviarSaldos({ disparo: 'prueba' }), /API de saldos/);
  await assert.rejects(avisos.enviarResumenDiario({ disparo: 'prueba' }), /API de movimientos/);
});
