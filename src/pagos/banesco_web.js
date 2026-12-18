// =========================================================
// Worker Banesco Web — pagos a "Terceros en Banesco" por BanescOnline
// =========================================================
// Copiado y adaptado de worker_web_banesco.js (bot P2P) SIN Supabase ni Binance:
//   · mismo flujo: login único → menú → Transferencia → Terceros en Banesco → formulario
//     → Aceptar → Confirmar → Clave de Operaciones Especiales (COE/OTP) → comprobante.
//   · mismas técnicas: búsqueda en iframes, inyección de texto (máscaras JS),
//     clic NATIVO en botones ASP.NET (WebForm_DoPostBackWithOptions), espera de postbacks.
//   · la COE se pide por Telegram a administración (callback pedirCOE) en vez de Supabase.
//   · el perfil de Chrome vive en data/sesion_banesco (propio de la empresa, nunca en git).
// =========================================================

import fs from 'node:fs';
import path from 'node:path';
import { crearSesionBanesco } from './sesion_banesco.js';

export const CONFIG_BANESCO_WEB = {
  URL_LOGIN: 'https://www.banesconline.com/mantis/Website/Login.aspx',
  SELECTORES: {
    // Login
    INPUT_USUARIO: '#txtUsuario',
    BOTON_LOGIN: '#bAceptar',
    INPUT_PASSWORD: '#txtClave',
    // Navegación
    PESTANA_INICIO: '#btnInicio',
    PESTANA_SALDO: '#btnPosicion',
    MENU_TRANSFERENCIAS: '#ctl00_ListMenuBtn',
    // Formulario de Transferencia (tercerosbanesco.aspx)
    CUENTA_DEBITAR: '#ctl00_cp_wz_ddlCuentaDebitar',
    INPUT_TIPO_CEDULA: '#ctl00_cp_wz_ddlNac',
    INPUT_CEDULA: '#ctl00_cp_wz_txtCedula',
    INPUT_CUENTA: '#ctl00_cp_wz_txtCuentaTransferir',
    INPUT_MONTO: '#ctl00_cp_wz_txtMonto',
    INPUT_CONCEPTO: '#ctl00_cp_wz_txtConcepto',
    INPUT_ALIAS: '#ctl00_cp_wz_txtAlias',
    // Wizard de confirmación
    BOTON_CONTINUAR: '#ctl00_cp_wz_StartNavigationTemplateContainerID_btnNext1',
    BTN_CONFIRMAR_1: '#ctl00_cp_wz_StepNavigationTemplateContainerID_btnNext',
    INPUT_CLAVE_OTP: '#ctl00_cp_wz_validarCoe_wzCoeOtp_txtCoeOtp',
    BTN_CONFIRMAR_OTP: '#ctl00_cp_wz_FinishNavigationTemplateContainerID_btnFinishComp',
    BTN_CONFIRMAR_OTP_ALT: '#ctl00_cp_wz_validarCoe_wzCoeOtp_StepNavigationTemplateContainerID_btnNext',
    // Cierre
    BTN_VOLVER_INICIO: '#ctl00_cp_wz_CRbo_btnReg',
    CONTENEDOR_COMPROBANTE: '#divComprobante',
  },
};

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

export function rutaChromePorDefecto() {
  const rutas = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return rutas.find((r) => fs.existsSync(r)) || null;
}

// 💰 Monto en formato Banesco 9774,20 (tolera 9.774,2 y 9774.20).
export function normalizarMontoBanesco(fiat) {
  let s = String(fiat ?? '');
  if (s.includes(',') && s.includes('.')) s = s.replace(/[.]/g, '').replace(',', '.');
  else if (s.includes(',')) s = s.replace(',', '.');
  const n = parseFloat(s);
  if (Number.isNaN(n)) return String(fiat ?? '');
  return n.toFixed(2).replace('.', ',');
}

// 🪪 Tipo (V/E/J/G/P) y dígitos de la cédula o RIF.
export function separarCedula(cedula, tipoCedula = 'V') {
  const raw = String(cedula || '').trim();
  let tipo = String(tipoCedula || 'V').toUpperCase();
  if (/^[VEJGP]/i.test(raw)) tipo = raw[0].toUpperCase();
  return { tipo, digitos: raw.replace(/[^0-9]/g, '') };
}

/**
 * Crea un worker con su propio navegador.
 * @param {object} o
 *   usuario, clave           credenciales de BanescOnline de la empresa
 *   sesionDir                carpeta del perfil de Chrome (sesión persistente)
 *   comprobantesDir          carpeta donde se guardan los comprobantes
 *   chromePath, headless     navegador (visible por defecto, como en el bot)
 *   urlLogin, selectores     para ajustar si Banesco cambia el portal
 *   pedirCOE(): Promise<string>   pide la Clave de Operaciones Especiales (Telegram)
 *   log(msg)
 */
export function crearWorkerBanesco(o) {
  const cfg = {
    URL_LOGIN: o.urlLogin || CONFIG_BANESCO_WEB.URL_LOGIN,
    S: { ...CONFIG_BANESCO_WEB.SELECTORES, ...(o.selectores || {}) },
  };
  const log = o.log || ((m) => console.log(`[banesco-web] ${m}`));
  let browser = null;
  let page = null;
  let loginEnCurso = false;
  let coeCache = null;
  let ocupado = false;
  let esperandoCOE = false;
  const sesion = crearSesionBanesco({ dir: o.sesionDir, log });

  async function lanzarNavegador() {
    if (browser && browser.connected !== false) return browser;
    const ejecutable = o.chromePath || rutaChromePorDefecto();
    if (!ejecutable) throw new Error('No se encontró Google Chrome. Indica la ruta en Ajustes → Pagos.');
    const { addExtra } = await import('puppeteer-extra');
    const core = (await import('puppeteer-core')).default;
    const puppeteer = addExtra(core);
    const Stealth = (await import('puppeteer-extra-plugin-stealth')).default;
    puppeteer.use(Stealth());
    fs.mkdirSync(o.sesionDir, { recursive: true });
    log(`Lanzando navegador (${o.headless ? 'oculto' : 'visible'})...`);
    browser = await puppeteer.launch({
      headless: Boolean(o.headless),
      defaultViewport: null,
      executablePath: ejecutable,
      userDataDir: o.sesionDir,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--start-maximized', '--disable-blink-features=AutomationControlled'],
    });
    browser.on('disconnected', () => {
      sesion.detener();
      browser = null;
      page = null;
    });
    const pages = await browser.pages();
    page = pages[0] || (await browser.newPage());
    await sesion.reponerCookies(page);
    await sesion.reponerLocalStorage(page);
    sesion.iniciarRespaldoPeriodico(page);
    return browser;
  }

  // ---------- utilidades de iframes (BanescOnline monta todo en frames) ----------
  async function buscarEnFrames(selector) {
    if (!page) return null;
    for (const frame of page.frames()) {
      if (frame.isDetached()) continue;
      const el = await frame.$(selector).catch(() => null);
      if (el) return el;
    }
    return null;
  }

  async function escribirEnFrames(selector, texto) {
    const el = await buscarEnFrames(selector);
    if (!el) throw new Error(`No se encontró el elemento: ${selector}`);
    await el
      .evaluate((n, val) => {
        n.value = val;
        n.dispatchEvent(new Event('input', { bubbles: true }));
        n.dispatchEvent(new Event('change', { bubbles: true }));
        n.dispatchEvent(new Event('blur', { bubbles: true }));
      }, String(texto))
      .catch(() => {});
    return el;
  }

  async function clickEnFrames(selector) {
    const el = await buscarEnFrames(selector);
    if (!el) throw new Error(`No se encontró el botón: ${selector}`);
    await el.evaluate((b) => b.click()).catch(() => {});
    return el;
  }

  // Clic NATIVO (ratón real): ASP.NET ignora el click() sintético en los postbacks.
  async function clickEnFramesReal(selector) {
    const el = await buscarEnFrames(selector);
    if (!el) throw new Error(`No se encontró el botón: ${selector}`);
    await el.click().catch(() => {});
    return el;
  }

  async function esperarSelector(selector, timeoutMs = 20000) {
    const inicio = Date.now();
    while (Date.now() - inicio < timeoutMs) {
      const el = await buscarEnFrames(selector);
      if (el) return el;
      await esperar(500);
    }
    log(`[DIAG] Selector no encontrado: ${selector} (${timeoutMs} ms)`);
    await diagnostico();
    return null;
  }

  // Igual que esperarSelector pero exige que el elemento esté VISIBLE (con tamaño en pantalla).
  // Evita dar por pagada una orden porque el botón del comprobante exista oculto en el HTML.
  async function esperarVisible(selector, timeoutMs = 20000) {
    const inicio = Date.now();
    while (Date.now() - inicio < timeoutMs) {
      for (const frame of page?.frames() || []) {
        if (frame.isDetached()) continue;
        for (const el of await frame.$$(selector).catch(() => [])) {
          const caja = await el.boundingBox().catch(() => null);
          if (caja && caja.width > 0 && caja.height > 0) return el;
        }
      }
      await esperar(500);
    }
    await diagnostico();
    return null;
  }

  async function diagnostico() {
    if (!page) return null;
    try {
      fs.mkdirSync(o.comprobantesDir, { recursive: true });
      const ruta = path.join(o.comprobantesDir, `diagnostico_${Date.now()}.png`);
      await page.screenshot({ path: ruta });
      log(`[DIAG] URL ${page.url()} · captura ${ruta}`);
      return ruta;
    } catch {
      return null;
    }
  }

  async function cerrarPopups() {
    const sels = ['.swal2-close', '.modal .close', '.modal-dialog .close', '.modal-header .close', 'button[aria-label="Cerrar"]', 'button[aria-label="Close"]', '#btnCerrar', '#btnCerrarModal', '#btnAceptarModal', '#btnAvisoAceptar', '#btnModalCerrar'];
    for (const sel of sels) {
      const el = await buscarEnFrames(sel).catch(() => null);
      if (el) {
        await el.click().catch(() => {});
        await esperar(600);
      }
    }
  }

  async function esperarDomListo(ms = 2500) {
    if (!page) return;
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 8000 }).catch(() => {});
    await esperar(ms);
  }

  // Clics muy seguidos sin esperar el UpdatePanel disparan "Access Denied" en Banesco.
  async function esperarPostback(ms = 1500) {
    if (!page) return;
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 12000 }).catch(() => {});
    await esperar(ms);
  }

  async function clickPorTexto(texto) {
    if (!page) return false;
    for (const frame of page.frames()) {
      if (frame.isDetached()) continue;
      const ok = await frame
        .evaluate((txt) => {
          const items = Array.from(document.querySelectorAll('a, button, li, span, div, td'));
          const m = items.filter((n) => (n.textContent || '').trim().toLowerCase().includes(String(txt).toLowerCase()));
          if (!m.length) return false;
          m.sort((a, b) => (a.textContent || '').trim().length - (b.textContent || '').trim().length);
          m[0].click();
          return true;
        }, texto)
        .catch(() => false);
      if (ok) return true;
    }
    return false;
  }

  async function esperarTextoYClick(texto, timeoutMs = 15000) {
    const inicio = Date.now();
    while (Date.now() - inicio < timeoutMs) {
      if (await clickPorTexto(texto)) return true;
      await esperar(1000);
    }
    return false;
  }

  async function cerrarModalConexionActiva() {
    if (!page) return false;
    for (const frame of page.frames()) {
      if (frame.isDetached()) continue;
      const ok = await frame
        .evaluate(() => {
          const body = (document.body?.innerText || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
          if (!body.includes('conexion activa')) return false;
          const items = Array.from(document.querySelectorAll('a, button, input[type=button], input[type=submit]'));
          const aceptar = items.find((n) => (n.textContent || n.value || '').trim().toLowerCase() === 'aceptar');
          if (aceptar) {
            aceptar.click();
            return true;
          }
          return false;
        })
        .catch(() => false);
      if (ok) return true;
    }
    return false;
  }

  // ---------- sesión ----------
  async function enDashboard() {
    const url = String(page?.url() || '').toLowerCase();
    return url.includes('default') || Boolean(await buscarEnFrames(cfg.S.MENU_TRANSFERENCIAS));
  }

  // Login ÚNICO: Banesco cierra la sesión si se recarga o se vuelve atrás.
  async function iniciarSesion() {
    while (loginEnCurso) await esperar(500);
    loginEnCurso = true;
    try {
      await lanzarNavegador();
      if (await enDashboard()) return true;
      if (!o.usuario || !o.clave) throw new Error('Faltan usuario y clave de BanescOnline (Ajustes → Pagos).');
      log('Entrando a BanescOnline...');
      await page.goto(cfg.URL_LOGIN, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      if (!(await buscarEnFrames(cfg.S.INPUT_USUARIO))) return enDashboard();
      await escribirEnFrames(cfg.S.INPUT_USUARIO, o.usuario);
      await clickEnFrames(cfg.S.BOTON_LOGIN);
      await esperar(2000);
      await cerrarModalConexionActiva();
      await esperar(2000);
      if (await buscarEnFrames(cfg.S.INPUT_USUARIO)) {
        await escribirEnFrames(cfg.S.INPUT_USUARIO, o.usuario);
        await clickEnFrames(cfg.S.BOTON_LOGIN);
        await esperar(2000);
      }
      const c = await esperarSelector(cfg.S.INPUT_PASSWORD, 15000);
      if (c) {
        const ce = await escribirEnFrames(cfg.S.INPUT_PASSWORD, o.clave);
        await ce.press('Enter').catch(() => {});
      }
      const d = await esperarSelector(cfg.S.MENU_TRANSFERENCIAS, 30000);
      log(d ? 'Sesión iniciada.' : 'No se detectó el panel de BanescOnline tras el login.');
      if (d) {
        await sesion.respaldarCookies(page, 'login');
        await sesion.respaldarLocalStorage(page);
      }
      return Boolean(d);
    } finally {
      loginEnCurso = false;
    }
  }

  async function verificarSesion() {
    if (!page) await lanzarNavegador();
    if (await enDashboard()) return true;
    return iniciarSesion();
  }

  async function mantenerSesionViva() {
    if (ocupado || !page) return;
    const el = (await buscarEnFrames(cfg.S.PESTANA_INICIO)) || (await buscarEnFrames(cfg.S.PESTANA_SALDO));
    if (el) await el.click().catch(() => {});
  }

  async function seleccionarCuentaOrigen(preferencia) {
    const select = await buscarEnFrames(cfg.S.CUENTA_DEBITAR);
    if (!select) return;
    const opciones = await select.$$eval('option', (opts) => opts.map((x) => ({ value: x.value, text: (x.textContent || '').trim() })));
    const pref = String(preferencia || '').replace(/\D/g, '').slice(-4);
    let idx = pref ? opciones.findIndex((x) => x.text.replace(/\D/g, '').endsWith(pref) || x.text.includes(pref)) : -1;
    if (idx < 0) idx = opciones.findIndex((x) => x.text.toLowerCase().includes('corriente'));
    if (idx < 0) idx = opciones.length > 1 ? 1 : 0;
    const valor = opciones[idx]?.value;
    if (valor !== undefined && valor !== '') await select.select(valor);
  }

  async function detectarErrorCOE() {
    const palabras = ['invalida', 'inválida', 'incorrecta', 'caducó', 'caduco', 'vencida', 'vencido', 'expirada', 'expirado'];
    for (const frame of page?.frames() || []) {
      if (frame.isDetached()) continue;
      const t = await frame.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
      if (palabras.some((p) => t.toLowerCase().includes(p))) return true;
    }
    return false;
  }

  async function capturarComprobante(orden) {
    const dir = path.join(o.comprobantesDir, String(orden.id));
    fs.mkdirSync(dir, { recursive: true });
    const ruta = path.join(dir, `comprobante_${Date.now()}.png`);
    const el = await esperarVisible(cfg.S.CONTENEDOR_COMPROBANTE, 3000);
    if (el) await el.screenshot({ path: ruta });
    else await page.screenshot({ path: ruta, fullPage: true });
    return ruta;
  }

  // Vigilante: corta el pago si pasa demasiado tiempo, sin contar la espera de la COE.
  function conVigilante(tarea, ms = 150000) {
    return new Promise((resolver, rechazar) => {
      let restante = ms;
      let desde = Date.now();
      const tic = setInterval(() => {
        if (esperandoCOE) {
          desde = Date.now();
          return;
        }
        restante -= Date.now() - desde;
        desde = Date.now();
        if (restante <= 0) {
          clearInterval(tic);
          rechazar(Object.assign(new Error(`El pago superó ${Math.round(ms / 1000)} s sin completarse.`), { timeout: true }));
        }
      }, 1000);
      tic.unref?.();
      tarea().then(
        (r) => {
          clearInterval(tic);
          resolver(r);
        },
        (e) => {
          clearInterval(tic);
          rechazar(e);
        },
      );
    });
  }

  async function leerValorEnFrames(selector) {
    const el = await buscarEnFrames(selector);
    if (!el) return null;
    return el.evaluate((n) => n.value).catch(() => null);
  }

  // Relee el formulario antes de enviarlo: una máscara JS podría haber cambiado el valor.
  async function verificarFormulario(orden) {
    const { digitos } = separarCedula(orden.cedula);
    const cuenta = String(orden.cuenta).replace(/\D/g, '');
    const leido = {
      cedula: String((await leerValorEnFrames(cfg.S.INPUT_CEDULA)) || '').replace(/\D/g, ''),
      cuenta: String((await leerValorEnFrames(cfg.S.INPUT_CUENTA)) || '').replace(/\D/g, ''),
      monto: String((await leerValorEnFrames(cfg.S.INPUT_MONTO)) || ''),
    };
    const num = (s) => parseFloat(String(s).replace(/\./g, '').replace(',', '.'));
    if (leido.cedula !== digitos) throw new Error(`La cédula del formulario no coincide (${leido.cedula || 'vacía'}).`);
    if (leido.cuenta !== cuenta) throw new Error(`La cuenta del formulario no coincide (${leido.cuenta || 'vacía'}).`);
    if (!(Math.abs(num(leido.monto) - num(normalizarMontoBanesco(orden.monto))) < 0.01)) {
      throw new Error(`El monto del formulario no coincide (${leido.monto || 'vacío'}).`);
    }
    return leido;
  }

  async function extraerReferencia() {
    if (!page) return null;
    for (const frame of page.frames()) {
      if (frame.isDetached()) continue;
      const ref = await frame
        .evaluate(() => {
          const texto = document.body?.innerText || '';
          const m = texto.match(/(?:referencia|n[uú]mero de operaci[oó]n|nro\.? de operaci[oó]n)\D{0,20}([0-9]{4,})/i);
          return m ? m[1] : null;
        })
        .catch(() => null);
      if (ref) return ref;
    }
    return null;
  }

  /**
   * Paga una orden a Terceros en Banesco.
   * orden: { id, cedula, cuenta (20 dígitos 0134...), monto, concepto, cuentaOrigen? }
   * @returns { rutaComprobante }
   */
  async function pagar(orden) {
    if (ocupado) throw new Error('El worker ya está procesando otro pago.');
    ocupado = true;
    let debitoEnviado = false;
    try {
      return await conVigilante(() => ejecutarPago(orden, () => { debitoEnviado = true; }));
    } catch (err) {
      // Si el débito ya se había enviado, el pago es INCIERTO: no se reintenta solo.
      if (debitoEnviado && !err.coe) err.pagoIncierto = true;
      throw err;
    } finally {
      ocupado = false;
    }
  }

  async function ejecutarPago(orden, marcarDebito) {
    if (!(await verificarSesion())) throw new Error('No se pudo iniciar sesión en BanescOnline.');
    await cerrarPopups();
    await esperarDomListo();
    await clickEnFrames(cfg.S.MENU_TRANSFERENCIAS);
    await esperarDomListo();
    await esperarTextoYClick('Transferencia', 15000);
    await esperarDomListo();
    await esperarTextoYClick('Terceros en Banesco', 15000);
    await esperarDomListo();
    if (!(await esperarSelector(cfg.S.INPUT_TIPO_CEDULA, 20000))) throw new Error('No cargó el formulario de Terceros en Banesco.');

    await seleccionarCuentaOrigen(orden.cuentaOrigen);
    const { tipo, digitos } = separarCedula(orden.cedula);
    const selTipo = await buscarEnFrames(cfg.S.INPUT_TIPO_CEDULA);
    if (selTipo) await selTipo.select(tipo);
    await escribirEnFrames(cfg.S.INPUT_CEDULA, digitos);
    await escribirEnFrames(cfg.S.INPUT_CUENTA, orden.cuenta);
    await escribirEnFrames(cfg.S.INPUT_MONTO, normalizarMontoBanesco(orden.monto));
    await escribirEnFrames(cfg.S.INPUT_CONCEPTO, String(orden.concepto || 'Pago').slice(0, 40));
    await escribirEnFrames(cfg.S.INPUT_ALIAS, 'Pago');
    await esperarDomListo();
    await esperar(3000); // ViewState de ASP.NET listo antes de enviar
    await verificarFormulario(orden);

    await clickEnFramesReal(cfg.S.BOTON_CONTINUAR);
    await esperarPostback();
    if (!(await esperarSelector(cfg.S.BTN_CONFIRMAR_1, 25000))) throw new Error('No apareció la confirmación de datos (revisa cédula, cuenta y monto).');
    await clickEnFramesReal(cfg.S.BTN_CONFIRMAR_1);
    await esperarPostback();

    if (!(await esperarSelector(cfg.S.INPUT_CLAVE_OTP, 25000))) throw new Error('No apareció la casilla de Clave de Operaciones Especiales.');

    for (let intento = 1; intento <= 2; intento += 1) {
      if (!coeCache) {
        esperandoCOE = true;
        try {
          coeCache = await o.pedirCOE(orden);
        } finally {
          esperandoCOE = false;
        }
      }
      await escribirEnFrames(cfg.S.INPUT_CLAVE_OTP, coeCache);
      await esperarPostback();

      const btnOtp = (await esperarSelector(cfg.S.BTN_CONFIRMAR_OTP, 8000)) || (await esperarSelector(cfg.S.BTN_CONFIRMAR_OTP_ALT, 8000));
      if (!btnOtp) throw new Error('No apareció el botón para aceptar el pago.');
      marcarDebito();
      await btnOtp.click().catch(() => {});
      await esperarPostback();

      const btnRegreso = await esperarVisible(cfg.S.BTN_VOLVER_INICIO, 25000);
      if (btnRegreso) {
        let rutaComprobante = null;
        try {
          rutaComprobante = await capturarComprobante(orden);
        } catch (e) {
          log(`No se pudo capturar el comprobante: ${e.message}`);
        }
        const referencia = await extraerReferencia();
        await btnRegreso.click().catch(() => {});
        await esperar(2000);
        return { rutaComprobante, referencia };
      }
      if (await detectarErrorCOE()) {
        coeCache = null;
        if (intento === 2) throw Object.assign(new Error('Clave de Operaciones Especiales inválida o vencida.'), { coe: true });
        log('Banesco rechazó la COE; se pide una nueva.');
        continue;
      }
      throw new Error('No apareció el comprobante tras aceptar el pago. REVISAR en BanescOnline antes de reintentar.');
    }
    throw Object.assign(new Error('Clave de Operaciones Especiales inválida o vencida.'), { coe: true });
  }

  return {
    pagar,
    iniciarSesion,
    mantenerSesionViva,
    olvidarCOE: () => {
      coeCache = null;
    },
    estado: () => ({ navegador: Boolean(browser), ocupado, coeEnMemoria: Boolean(coeCache) }),
    cerrar: async () => {
      sesion.detener();
      if (page) await sesion.respaldarCookies(page, 'cierre').catch(() => {});
      if (browser) await browser.close().catch(() => {});
      browser = null;
      page = null;
    },
  };
}
