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
 * Crea el worker de pagos. `o` recibe usuario, clave, chromePath, headless, urlLogin,
 * sesionDir, comprobantesDir y pedirCOE(orden) → Promise<string>.
 */
export function crearWorkerBanesco(o = {}) {
  const cfg = CONFIG_BANESCO_WEB;
  const S = cfg.SELECTORES;
  const log = (m) => console.log(`[banesco] ${m}`);
  let browser = null;
  let page = null;
  let loginEnCurso = false;
  let coeCache = null;
  let ocupado = false;
  let esperandoCOE = false;
  const sesion = crearSesionBanesco({ dir: o.sesionDir, log });

  async function buscarEnFrames(selector) {
    if (!page) return null;
    for (const frame of page.frames()) {
      if (frame.isDetached()) continue;
      const el = await frame.$(selector).catch(() => null);
      if (el) return el;
    }
    return null;
  }

  async function esperarSelector(selector, ms = 15000) {
    const hasta = Date.now() + ms;
    while (Date.now() < hasta) {
      const el = await buscarEnFrames(selector);
      if (el) return el;
      await esperar(300);
    }
    return null;
  }

  async function esperarVisible(selector, ms = 15000) {
    const hasta = Date.now() + ms;
    while (Date.now() < hasta) {
      const el = await buscarEnFrames(selector);
      if (el) {
        const visible = await el.isIntersectingViewport().catch(() => true);
        if (visible) return el;
      }
      await esperar(300);
    }
    return null;
  }

  async function escribirEnFrames(selector, valor) {
    const el = await esperarSelector(selector, 15000);
    if (!el) throw new Error(`No se encontró el campo ${selector}.`);
    await el.click({ clickCount: 3 }).catch(() => {});
    await el.evaluate((n) => {
      n.value = '';
      n.dispatchEvent(new Event('input', { bubbles: true }));
      n.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await el.type(String(valor), { delay: 25 });
    return el;
  }

  async function clickEnFrames(selector) {
    const el = await esperarSelector(selector, 15000);
    if (!el) throw new Error(`No se encontró ${selector}.`);
    await el.click().catch(() => {});
    return el;
  }

  // Clic nativo: dispara el postback de ASP.NET igual que un clic real.
  async function clickEnFramesReal(selector) {
    const el = await esperarSelector(selector, 15000);
    if (!el) throw new Error(`No se encontró ${selector}.`);
    await el.evaluate((n) => {
      if (typeof n.click === 'function') n.click();
      else n.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    return el;
  }

  async function esperarTextoYClick(texto, ms = 15000) {
    const hasta = Date.now() + ms;
    while (Date.now() < hasta) {
      for (const frame of page.frames()) {
        if (frame.isDetached()) continue;
        const el = await frame.$(`text/${texto}`).catch(() => null);
        if (el) {
          await el.click().catch(() => {});
          return el;
        }
      }
      await esperar(300);
    }
    throw new Error(`No se encontró el enlace "${texto}".`);
  }

  async function esperarDomListo() {
    if (!page) return;
    await page.waitForNetworkIdle({ idleTime: 400, timeout: 20000 }).catch(() => {});
  }

  async function esperarPostback() {
    await esperarDomListo();
    await esperar(600);
  }

  async function cerrarPopups() {
    if (!page) return;
    for (const frame of page.frames()) {
      if (frame.isDetached()) continue;
      await frame
        .evaluate(() => {
          for (const b of document.querySelectorAll('button, a, input[type=button]')) {
            const t = (b.innerText || b.value || '').trim().toLowerCase();
            if (/^(cerrar|aceptar|continuar|entendido|ok)$/.test(t) && b.offsetParent) b.click();
          }
        })
        .catch(() => {});
    }
  }

  async function detectarErrorCOE() {
    if (!page) return false;
    for (const frame of page.frames()) {
      if (frame.isDetached()) continue;
      const t = await frame.evaluate(() => document.body?.innerText || '').catch(() => '');
      if (/coe\s*(inv[aá]lid|incorrect|vencid)|clave\s*(inv[aá]lid|incorrect|vencid)/i.test(t)) return true;
    }
    return false;
  }

  async function seleccionarCuentaOrigen(ultimos4) {
    if (!ultimos4) return;
    const sel = await buscarEnFrames(S.CUENTA_DEBITAR);
    if (!sel) return;
    const valor = await sel.evaluate((n, u) => {
      const opt = [...n.options].find((x) => x.textContent.replace(/\D/g, '').endsWith(u));
      return opt ? opt.value : null;
    }, String(ultimos4).replace(/\D/g, '').slice(-4));
    if (valor) await sel.select(valor);
  }

  async function capturarComprobante(orden) {
    if (!page) return null;
    const cont = await buscarEnFrames(S.CONTENEDOR_COMPROBANTE);
    const dir = o.comprobantesDir;
    fs.mkdirSync(dir, { recursive: true });
    const archivo = path.join(dir, `comprobante_${orden.id}_${Date.now()}.png`);
    if (cont) await cont.screenshot({ path: archivo }).catch(() => {});
    else await page.screenshot({ path: archivo, fullPage: true }).catch(() => {});
    return fs.existsSync(archivo) ? archivo : null;
  }

  async function lanzarNavegador() {
    if (browser) return browser;
    const puppeteer = (await import('puppeteer-core')).default;
    const chromePath = o.chromePath || rutaChromePorDefecto();
    if (!chromePath) throw new Error('No se encontró Chrome. Indica la ruta en Ajustes → Pagos.');
    fs.mkdirSync(o.sesionDir, { recursive: true });
    browser = await puppeteer.launch({
      headless: Boolean(o.headless),
      executablePath: chromePath,
      userDataDir: o.sesionDir,
      defaultViewport: null,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled', '--start-maximized'],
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

  async function verificarSesion() {
    if (!page) await lanzarNavegador();
    if (await buscarEnFrames(S.MENU_TRANSFERENCIAS)) return true;
    if (loginEnCurso) return false;
    loginEnCurso = true;
    try {
      await page.goto(o.urlLogin || cfg.URL_LOGIN, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await esperarDomListo();
      if (await buscarEnFrames(S.MENU_TRANSFERENCIAS)) return true;
      if (!o.usuario || !o.clave) throw new Error('Faltan el usuario y la clave de BanescOnline en Ajustes → Pagos.');
      await escribirEnFrames(S.INPUT_USUARIO, o.usuario);
      await clickEnFrames(S.BOTON_LOGIN);
      await esperarPostback();
      await escribirEnFrames(S.INPUT_PASSWORD, o.clave);
      await clickEnFrames(S.BOTON_LOGIN);
      await esperarPostback();
      const d = await esperarSelector(S.MENU_TRANSFERENCIAS, 30000);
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
      cedula: String((await leerValorEnFrames(S.INPUT_CEDULA)) || '').replace(/\D/g, ''),
      cuenta: String((await leerValorEnFrames(S.INPUT_CUENTA)) || '').replace(/\D/g, ''),
      monto: String((await leerValorEnFrames(S.INPUT_MONTO)) || ''),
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
   * @returns {Promise<{rutaComprobante: string|null, referencia: string|null}>}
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
    await clickEnFrames(S.MENU_TRANSFERENCIAS);
    await esperarDomListo();
    await esperarTextoYClick('Transferencia', 15000);
    await esperarDomListo();
    await esperarTextoYClick('Terceros en Banesco', 15000);
    await esperarDomListo();
    if (!(await esperarSelector(S.INPUT_TIPO_CEDULA, 20000))) throw new Error('No cargó el formulario de Terceros en Banesco.');

    await seleccionarCuentaOrigen(orden.cuentaOrigen);
    const { tipo, digitos } = separarCedula(orden.cedula);
    const selTipo = await buscarEnFrames(S.INPUT_TIPO_CEDULA);
    if (selTipo) await selTipo.select(tipo);
    await escribirEnFrames(S.INPUT_CEDULA, digitos);
    await escribirEnFrames(S.INPUT_CUENTA, orden.cuenta);
    await escribirEnFrames(S.INPUT_MONTO, normalizarMontoBanesco(orden.monto));
    await escribirEnFrames(S.INPUT_CONCEPTO, String(orden.concepto || 'Pago').slice(0, 40));
    await escribirEnFrames(S.INPUT_ALIAS, 'Pago');
    await esperarDomListo();
    await esperar(3000); // ViewState de ASP.NET listo antes de enviar
    await verificarFormulario(orden);

    await clickEnFramesReal(S.BOTON_CONTINUAR);
    await esperarPostback();
    if (!(await esperarSelector(S.BTN_CONFIRMAR_1, 25000))) throw new Error('No apareció la confirmación de datos (revisa cédula, cuenta y monto).');
    await clickEnFramesReal(S.BTN_CONFIRMAR_1);
    await esperarPostback();

    if (!(await esperarSelector(S.INPUT_CLAVE_OTP, 25000))) throw new Error('No apareció la casilla de Clave de Operaciones Especiales.');

    for (let intento = 1; intento <= 2; intento += 1) {
      if (!coeCache) {
        esperandoCOE = true;
        try {
          coeCache = await o.pedirCOE(orden);
        } finally {
          esperandoCOE = false;
        }
      }
      await escribirEnFrames(S.INPUT_CLAVE_OTP, coeCache);
      await esperarPostback();

      const btnOtp = (await esperarSelector(S.BTN_CONFIRMAR_OTP, 8000)) || (await esperarSelector(S.BTN_CONFIRMAR_OTP_ALT, 8000));
      if (!btnOtp) throw new Error('No apareció el botón para aceptar el pago.');
      marcarDebito();
      await btnOtp.click().catch(() => {});
      await esperarPostback();

      const btnRegreso = await esperarVisible(S.BTN_VOLVER_INICIO, 25000);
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
    iniciarSesion: verificarSesion,
    mantenerSesionViva: async () => {
      if (!page || page.isClosed?.()) return false;
      await sesion.respaldarCookies(page, 'latido');
      return true;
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
