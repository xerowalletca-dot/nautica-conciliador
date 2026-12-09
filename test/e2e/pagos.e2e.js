// Prueba de punta a punta del worker de pagos contra la réplica local de BanescOnline.
// Requiere Chrome/Chromium:  CHROME_PATH="/ruta/a/chrome" node test/e2e/pagos.e2e.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pagos-e2e-'));
process.env.APP_SECRET = 'e2e';

const chrome = process.env.CHROME_PATH;
if (!chrome || !fs.existsSync(chrome)) {
  console.log('Omitida: define CHROME_PATH con la ruta de Chrome/Chromium.');
  process.exit(0);
}

const { iniciarMock } = await import('./mock_banesconline.js');
const store = await import('../../src/lib/store.js');
const pagos = await import('../../src/pagos/ordenes.js');

const mock = await iniciarMock({ coeValida: '12345678' });
const s = store.defaultSettings();
s.pagos = { ...s.pagos, activo: true, usuario: 'NAUTICAEMP', password: 'Clave.Secreta1', chromePath: chrome, headless: true, urlLogin: `${mock.url}/mantis/Website/Login.aspx`, cuentaOrigen: '5394' };
store.saveSettings(s);

// La COE se "escribe en Telegram" cuando el worker la pide (la primera vez mal, para probar el rechazo).
let intentos = 0;
const vigilante = setInterval(() => {
  if (pagos.estadoCOE().esperando) {
    intentos++;
    pagos.entregarCOE(intentos === 1 ? '99999999' : '12345678');
  }
}, 300);

async function esperarFin(id, limiteMs = 180000) {
  const t0 = Date.now();
  while (Date.now() - t0 < limiteMs) {
    const o = pagos.obtenerOrden(id);
    if (!['APROBADA', 'PROCESANDO'].includes(o.estado)) return o;
    if (o.estado === 'APROBADA' && !pagos.estadoWorker().procesando) await pagos.procesarCola();
    await new Promise((res) => setTimeout(res, 300));
  }
  throw new Error('La orden no terminó a tiempo');
}

try {
  // 1) Orden con COE incorrecta → REVISION y la clave se olvida
  const o1 = await pagos.crearOrden({ cedula: 'v-12.345.678', cuenta: '0134-0001-11-2222333344', monto: '1.500,50', concepto: 'Pago factura 123' }, { solicitante: '@mauricio' });
  assert.equal(o1.estado, 'POR_APROBAR');
  await pagos.aprobarOrden(o1.id, '@yorlyes');
  const r = await esperarFin(o1.id);
  assert.equal(r.estado, 'REVISION', `esperaba REVISION y quedó ${r.estado}: ${r.error}`);
  assert.match(r.error, /inválida o vencida/);
  console.log('✔ COE incorrecta → orden en REVISION sin reintento automático');

  // 2) Reintento autorizado con la clave correcta → PAGADA con comprobante
  pagos.reintentarOrden(o1.id, '@yorlyes');
  const pagada = await esperarFin(o1.id);
  assert.equal(pagada.estado, 'PAGADA', `quedó ${pagada.estado}: ${pagada.error}`);
  assert.ok(pagada.comprobante && fs.existsSync(pagada.comprobante), 'falta el comprobante');
  console.log('✔ Pago realizado, comprobante:', pagada.comprobante);

  // 3) Lo que "recibió el banco"
  assert.deepEqual(mock.recibidos.login, { usuario: 'NAUTICAEMP', clave: 'Clave.Secreta1' });
  assert.equal(mock.recibidos.length, 1);
  assert.deepEqual(mock.recibidos[0], { origen: 'C', tipo: 'V', cedula: '12345678', cuenta: '01340001112222333344', monto: '1500,50', concepto: 'Pago factura 123', coe: '12345678' });
  console.log('✔ Datos enviados al banco:', JSON.stringify(mock.recibidos[0]));

  // 4) Segundo pago: usa la COE en memoria (no la vuelve a pedir) y la cuenta origen por últimos 4 dígitos
  const antes = intentos;
  const o2 = await pagos.crearOrden({ cedula: 'J123456789', cuenta: '01349999888877776666', monto: '250', concepto: 'Proveedor X' }, { solicitante: 'panel' });
  await pagos.aprobarOrden(o2.id, 'panel');
  assert.equal((await esperarFin(o2.id)).estado, 'PAGADA');
  assert.equal(intentos, antes, 'no debía volver a pedir la COE');
  assert.equal(mock.recibidos[1].tipo, 'J');
  assert.equal(mock.recibidos[1].monto, '250,00');
  console.log('✔ Segundo pago con la COE en memoria (sin pedirla de nuevo)');
  console.log('\nE2E OK');
} catch (err) {
  console.error('✖ E2E FALLÓ:', err);
  process.exitCode = 1;
} finally {
  clearInterval(vigilante);
  mock.cerrar();
  process.exit(process.exitCode || 0);
}
