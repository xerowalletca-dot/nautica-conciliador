import './lib/env.js';
import crypto from 'node:crypto';
import express from 'express';
import { PUBLIC_DIR } from './lib/paths.js';
import { loadSettings, saveSettings, maskSettings, mergeIncoming, loadHistory, defaultSettings } from './lib/store.js';
import { OdooClient, guessDbFromUrl, normalizeOdooUrl } from './lib/odoo.js';
import { TelegramClient } from './lib/telegram.js';
import { BANCOS, MODOS, nuevaCuenta } from './bancos/catalogo.js';
import { DATOS_MANUAL_QA } from './bancos/banesco.js';
import { DATOS_MANUAL_CALIDAD } from './bancos/bdv.js';
import fs from 'node:fs';
import {
  listarOrdenes, obtenerOrden, crearOrden, aprobarOrden, rechazarOrden, reintentarOrden, marcarPagadaManual,
  entregarCOE, estadoWorker, abrirSesionBanesco, iniciarProcesadorPagos,
} from './pagos/ordenes.js';
import { probarCuenta, capacidades, consultarSaldo } from './bancos/conectores.js';
import { ejecutarSincronizacion, iniciarProgramador, estadoAutomatizacion } from './automatizacion/diaria.js';
import { iniciarAvisos, estadoAvisos, enviarSaldos, enviarResumenDiario, textoSaldoGeneral } from './automatizacion/avisos.js';
import { tasaBCV, tasaConocida } from './bancos/bcv.js';
import { verificarPago, cuentasVerificables, historialVerificaciones } from './cobranza/verificador.js';
import { analizar, analizarDesdeBanco, rangoPendiente, obtenerAnalisis, excelDe, subirAOdoo, enviarATelegram } from './conciliador/servicio.js';
import { todayIn } from './conciliador/reglas.js';
import { reiniciarBot, estadoBot } from './telegram/bot.js';

const app = express();
const PORT = Number(process.env.PORT) || 3900;
const HOST = process.env.HOST || '127.0.0.1';

app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));
app.use(express.static(PUBLIC_DIR));

const ruta = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  const status = err.status || (err.tipo === 'credenciales' ? 401 : err.tipo === 'conexion' ? 502 : 400);
  res.status(status).json({ error: err.message, codigo: err.codigo || null });
});

app.get('/api/estado', ruta((req, res) => {
  const s = loadSettings();
  res.json({
    empresa: s.empresa,
    cuentas: s.cuentas.length,
    odoo: Boolean(s.odoo.url && s.odoo.db),
    telegram: Boolean(s.telegram.token),
    automatizacion: estadoAutomatizacion(),
    bot: estadoBot(),
    version: process.env.npm_package_version || '0.1.0',
  });
}));

app.get('/api/ajustes', ruta((req, res) => res.json(maskSettings(loadSettings()))));

app.put('/api/ajustes', ruta((req, res) => {
  const actual = loadSettings();
  const nuevo = mergeIncoming(req.body || {}, actual);
  saveSettings(nuevo);
  reiniciarBot();
  res.json(maskSettings(loadSettings()));
}));

app.post('/api/ajustes/reiniciar', ruta((req, res) => {
  saveSettings(defaultSettings());
  reiniciarBot();
  res.json(maskSettings(loadSettings()));
}));

app.get('/api/historial', ruta((req, res) => res.json(loadHistory().slice(0, 200))));

app.get('/api/catalogo', (req, res) => res.json({ bancos: BANCOS, modos: MODOS, cuentaNueva: nuevaCuenta(), presets: { '0134': DATOS_MANUAL_QA, '0102': DATOS_MANUAL_CALIDAD } }));

// ---------------- Odoo ----------------

app.post('/api/odoo/probar', ruta(async (req, res) => {
  const s = loadSettings();
  const odoo = new OdooClient(s.odoo, { timeoutMs: 20000 });
  const pasos = [];
  const version = await odoo.version();
  pasos.push(`servidor ✔ (${version.server_version || 'Odoo'})`);
  const uid = await odoo.authenticate();
  pasos.push(`autenticación ✔ (uid ${uid})`);
  res.json({ ok: true, mensaje: pasos.join(' · ') });
}));

// ---------------- Telegram ----------------

app.post('/api/telegram/probar', ruta(async (req, res) => {
  const s = loadSettings();
  const tg = new TelegramClient(s.telegram.token);
  const me = await tg.getMe();
  const envios = [];
  for (const chat of s.telegram.adminChatIds || []) {
    try {
      await tg.sendMessage(chat, '✅ Conciliador Náutica conectado.');
      envios.push({ chat, ok: true });
    } catch (err) {
      envios.push({ chat, ok: false, error: err.message });
    }
  }
  res.json({ ok: true, bot: me.username, envios });
}));

// ---------------- Bancos ----------------

app.post('/api/bancos/:id/probar', ruta(async (req, res) => {
  const cuenta = loadSettings().cuentas.find((c) => c.id === req.params.id);
  if (!cuenta) throw new Error('Cuenta no encontrada; guarda los ajustes primero.');
  res.json(await probarCuenta(cuenta));
}));

app.get('/api/bancos/:id/saldo', ruta(async (req, res) => {
  const cuenta = loadSettings().cuentas.find((c) => c.id === req.params.id);
  if (!cuenta) throw new Error('Cuenta no encontrada; guarda los ajustes primero.');
  if (!capacidades(cuenta.banco).saldo) throw new Error('Este banco no tiene API de saldos configurada.');
  res.json({ saldos: await consultarSaldo(cuenta) });
}));

// ---------------- Conciliación ----------------

app.post('/api/conciliar', ruta(async (req, res) => {
  const { cuentaId, dia, texto, nombreArchivo } = req.body || {};
  res.json(await analizar({ cuentaId, dia, texto, nombreArchivo }));
}));

app.post('/api/conciliar/banco', ruta(async (req, res) => {
  const { cuentaId, dia } = req.body || {};
  res.json(await analizarDesdeBanco({ cuentaId, dia }));
}));

app.get('/api/conciliar/pendiente', ruta(async (req, res) => {
  res.json(await rangoPendiente(req.query.cuentaId));
}));

app.get('/api/conciliar/:id', ruta((req, res) => res.json(obtenerAnalisis(req.params.id))));

app.get('/api/conciliar/:id/excel', ruta(async (req, res) => {
  const { buffer, nombre } = await excelDe(req.params.id);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
  res.send(Buffer.from(buffer));
}));

app.post('/api/conciliar/:id/odoo', ruta(async (req, res) => res.json(await subirAOdoo(req.params.id))));

app.post('/api/conciliar/:id/telegram', ruta(async (req, res) => res.json(await enviarATelegram(req.params.id))));

// ---------------- Automatización ----------------

app.post('/api/automatizacion/ejecutar', ruta(async (req, res) => {
  res.json(await ejecutarSincronizacion({ disparo: 'panel', cuentaId: req.body?.cuentaId || null }));
}));

// ---------------- Avisos: saldos y resumen diario ----------------

app.get('/api/avisos', ruta((req, res) => res.json(estadoAvisos())));

app.post('/api/avisos/saldos', ruta(async (req, res) => res.json(await enviarSaldos({ disparo: 'panel' }))));

app.get('/api/avisos/saldos', ruta(async (req, res) => {
  const texto = await textoSaldoGeneral();
  res.json({ texto });
}));

app.post('/api/avisos/resumen', ruta(async (req, res) => res.json(await enviarResumenDiario({ disparo: 'panel', dia: req.body?.dia || null }))));

// ---------------- Tasa BCV ----------------

app.get('/api/bcv', ruta(async (req, res) => {
  try {
    res.json(await tasaBCV({ forzar: req.query.forzar === '1' }));
  } catch (err) {
    const conocida = tasaConocida();
    res.json({ tasa: conocida?.tasa || 0, fecha: conocida?.fecha || null, fuente: 'cache', error: err.message });
  }
}));

// ---------------- Verificación de pagos ----------------

app.get('/api/verificar/cuentas', ruta((req, res) => res.json({ cuentas: cuentasVerificables() })));

app.post('/api/verificar', ruta(async (req, res) => res.json(await verificarPago(req.body || {}))));

app.get('/api/verificar/historial', ruta((req, res) => res.json(historialVerificaciones())));

// ---------------- Pagos ----------------

app.get('/api/pagos', ruta((req, res) => res.json({ ordenes: listarOrdenes().slice(-200).reverse(), worker: estadoWorker(), activo: Boolean(loadSettings().pagos?.activo) })));
app.post('/api/pagos', ruta(async (req, res) => res.json(await crearOrden(req.body || {}, { solicitante: 'panel' }))));
app.post('/api/pagos/coe', ruta((req, res) => res.json({ ok: entregarCOE(req.body?.clave) })));
app.post('/api/pagos/sesion', ruta(async (req, res) => res.json({ ok: await abrirSesionBanesco() })));
app.post('/api/pagos/:id/aprobar', ruta(async (req, res) => res.json(await aprobarOrden(req.params.id, 'panel'))));
app.post('/api/pagos/:id/rechazar', ruta(async (req, res) => res.json(await rechazarOrden(req.params.id, 'panel', req.body?.motivo || ''))));
app.post('/api/pagos/:id/reintentar', ruta((req, res) => res.json(reintentarOrden(req.params.id, 'panel'))));
app.post('/api/pagos/:id/pagada', ruta((req, res) => res.json(marcarPagadaManual(req.params.id, 'panel'))));
app.get('/api/pagos/:id/comprobante', ruta((req, res) => {
  const o = obtenerOrden(req.params.id);
  if (!o.comprobante || !fs.existsSync(o.comprobante)) throw new Error('Esta orden no tiene comprobante.');
  res.sendFile(o.comprobante);
}));

app.use((req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));

iniciarProgramador();
iniciarAvisos();
iniciarProcesadorPagos();

app.listen(PORT, HOST, () => {
  console.log(`Conciliador Náutica en http://${HOST}:${PORT}`);
});
