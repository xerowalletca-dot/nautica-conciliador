import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'conciliador-pagos-'));
process.env.APP_SECRET = 'clave-de-prueba';

const store = await import('../src/lib/store.js');
const pagos = await import('../src/pagos/ordenes.js');
const { normalizarMontoBanesco, separarCedula } = await import('../src/pagos/banesco_web.js');

const s = store.defaultSettings();
s.pagos = { ...s.pagos, activo: true, limitePorOrden: 10000 };
store.saveSettings(s);

/** Worker falso: registra los pagos sin abrir navegador. */
function fabricaFalsa(resultado) {
  const pagados = [];
  const fabrica = () => ({
    pagar: async (o) => {
      if (resultado instanceof Error) throw resultado;
      pagados.push(o);
      return { rutaComprobante: null };
    },
    estado: () => ({}),
    cerrar: async () => {},
    mantenerSesionViva: async () => {},
  });
  return { fabrica, pagados };
}

test('formato Banesco del monto y cédula', () => {
  assert.equal(normalizarMontoBanesco('1.500,5'), '1500,50');
  assert.equal(normalizarMontoBanesco(9774.2), '9774,20');
  assert.deepEqual(separarCedula('j-12.345.678-9'), { tipo: 'J', digitos: '123456789' });
});

test('validaciones: cédula, cuenta Banesco de 20 dígitos, monto, concepto y límite', () => {
  assert.deepEqual(pagos.validarDatos({ cedula: 'v12345678', cuenta: '0134 0001 11 2222333344', monto: '1.500,50', concepto: 'Factura 1' }, { limitePorOrden: 0 }), {
    cedula: 'V12345678',
    cuenta: '01340001112222333344',
    monto: 1500.5,
    concepto: 'Factura 1',
  });
  assert.throws(() => pagos.validarDatos({ cedula: 'X1', cuenta: '01340001112222333344', monto: 1, concepto: 'a' }), /Cédula/);
  assert.throws(() => pagos.validarDatos({ cedula: 'V12345678', cuenta: '0134000111', monto: 1, concepto: 'a' }), /20 dígitos/);
  assert.throws(() => pagos.validarDatos({ cedula: 'V12345678', cuenta: '01020001112222333344', monto: 1, concepto: 'a' }), /solo a cuentas Banesco/);
  assert.throws(() => pagos.validarDatos({ cedula: 'V12345678', cuenta: '01340001112222333344', monto: 0, concepto: 'a' }), /Monto/);
  assert.throws(() => pagos.validarDatos({ cedula: 'V12345678', cuenta: '01340001112222333344', monto: 5, concepto: '' }), /concepto/);
  assert.throws(() => pagos.validarDatos({ cedula: 'V12345678', cuenta: '01340001112222333344', monto: 20000, concepto: 'x' }, { limitePorOrden: 10000 }), /límite/);
});

test('flujo: nada se paga sin aprobación; aprobada → PAGADA', async () => {
  const { fabrica, pagados } = fabricaFalsa();
  const o = await pagos.crearOrden({ cedula: 'V12345678', cuenta: '01340001112222333344', monto: '100', concepto: 'Prueba' }, { solicitante: '@mauricio' });
  assert.equal(await pagos.procesarCola({ fabrica }), null, 'sin aprobar no se procesa');
  assert.equal(pagados.length, 0);
  await assert.rejects(pagos.crearOrden({ cedula: 'V12345678', cuenta: '01340001112222333344', monto: '100', concepto: 'Otra vez' }), /Ya existe la orden/);
  await pagos.rechazarOrden(o.id, '@yorlyes', 'duplicada');
  assert.equal(pagos.obtenerOrden(o.id).estado, 'RECHAZADA');
  await assert.rejects(pagos.aprobarOrden(o.id, '@yorlyes'), /RECHAZADA/);

  const o2 = await pagos.crearOrden({ cedula: 'V87654321', cuenta: '01349999888877776666', monto: '250', concepto: 'Proveedor' });
  const s2 = store.loadSettings();
  s2.pagos.activo = false;
  store.saveSettings(s2);
  await pagos.aprobarOrden(o2.id, '@yorlyes');
  assert.equal(await pagos.procesarCola({ fabrica }), null, 'apagado: no paga');
  s2.pagos.activo = true;
  store.saveSettings(s2);
  const r = await pagos.procesarCola({ fabrica });
  assert.equal(r.estado, 'PAGADA');
  assert.equal(pagados[0].cuenta, '01349999888877776666');
  assert.deepEqual(r.historial.map((h) => h.evento), ['creada', 'aprobada', 'pago iniciado', 'pagada']);
});

test('si el pago falla queda en REVISION y solo se reintenta a mano', async () => {
  const { fabrica } = fabricaFalsa(new Error('Banesco no respondió'));
  const o = await pagos.crearOrden({ cedula: 'V11111111', cuenta: '01341111222233334444', monto: '10', concepto: 'Falla' });
  const ajustes = store.loadSettings();
  ajustes.pagos.activo = false; // que la aprobación no dispare el worker real en segundo plano
  store.saveSettings(ajustes);
  await pagos.aprobarOrden(o.id, 'admin');
  ajustes.pagos.activo = true;
  store.saveSettings(ajustes);
  const r = await pagos.procesarCola({ fabrica });
  assert.equal(r.estado, 'REVISION');
  assert.equal(await pagos.procesarCola({ fabrica }), null, 'no se reintenta solo');
  assert.throws(() => pagos.marcarPagadaManual(pagos.obtenerOrden(o.id).numero + 100, 'x'), /No existe/);
  pagos.marcarPagadaManual(o.id, 'admin');
  assert.equal(pagos.obtenerOrden(o.id).estado, 'PAGADA');
});

test('COE: solo cuando un pago la espera, y numérica', () => {
  assert.throws(() => pagos.entregarCOE('12345678'), /No hay ningún pago esperando/);
  assert.throws(() => pagos.entregarCOE('abc'), /numérica/);
});

test('comando /pagar', () => {
  assert.deepEqual(pagos.leerComandoPagar('/pagar V12345678 01340001112222333344 1.500,00 Pago factura 123'), {
    cedula: 'V12345678',
    cuenta: '01340001112222333344',
    monto: '1.500,00',
    concepto: 'Pago factura 123',
    moneda: 'VES',
  });
  assert.deepEqual(pagos.leerComandoPagar('/pagar V12345678 01340001112222333344 100 USD Pago factura 123'), {
    cedula: 'V12345678',
    cuenta: '01340001112222333344',
    monto: '100',
    concepto: 'Pago factura 123',
    moneda: 'USD',
  });
  assert.equal(pagos.leerComandoPagar('/pagar V12345678 01340001112222333344 100$ Pago').moneda, 'USD');
  assert.throws(() => pagos.leerComandoPagar('/pagar V1 0134'), /Formato/);
});

test('monto en dólares: se convierte con la tasa BCV del día', async () => {
  const ajustes = store.loadSettings();
  ajustes.empresa.tasaBCVManual = 887.302;
  store.saveSettings(ajustes);
  const r = await pagos.convertirSiEsDolares({ monto: '100', moneda: 'USD', cedula: 'V12345678', cuenta: '01340001112222333344', concepto: 'x' });
  assert.equal(r.monto, 88730.2);
  assert.equal(r.moneda, 'VES');
  assert.equal(r.montoUsd, 100);
  assert.equal(r.tasaBCV, 887.302);
  const sinUsd = await pagos.convertirSiEsDolares({ monto: '1.500,00', cedula: 'V1', cuenta: '0134', concepto: 'x' });
  assert.equal(sinUsd.moneda, 'VES');
  assert.equal(sinUsd.monto, '1.500,00');
  const o = await pagos.crearOrden({ cedula: 'V55555555', cuenta: '01345555666677778888', monto: '10', moneda: 'USD', concepto: 'Dólares' });
  assert.equal(o.monto, 8873.02);
  assert.equal(o.montoUsd, 10);
  assert.equal(o.tasaBCV, 887.302);
  ajustes.empresa.tasaBCVManual = 0;
  store.saveSettings(ajustes);
});
