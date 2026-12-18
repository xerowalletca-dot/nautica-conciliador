// Respaldo y reposición de la sesión de BanescOnline (cookies + localStorage).
// Copiado del worker del bot P2P: la sesión vive en el perfil de Chrome, pero se
// respalda en JSON para sobrevivir a un cierre brusco o a un perfil corrupto.
import fs from 'node:fs';
import path from 'node:path';

// Reponer cookies de sesión viejas provoca el modal "conexión activa" en Banesco.
const COOKIE_DE_SESION = /sessionid|aspxauth|requestverification/i;

export const esDeBanesco = (c) => /banesco/i.test(String(c?.domain || ''));

export const firmaCookies = (lista) =>
  lista
    .map((c) => `${c.name}|${c.domain}|${c.path}|${c.value}`)
    .sort()
    .join(';');

function escribirAtomico(archivo, datos) {
  fs.mkdirSync(path.dirname(archivo), { recursive: true });
  fs.writeFileSync(`${archivo}.tmp`, JSON.stringify(datos));
  fs.renameSync(`${archivo}.tmp`, archivo);
}

function leerJson(archivo) {
  try {
    return JSON.parse(fs.readFileSync(archivo, 'utf8'));
  } catch {
    return null;
  }
}

export function crearSesionBanesco({ dir, log = () => {} }) {
  const archivoCookies = path.join(dir, 'banesco_cookies.json');
  const archivoStorage = path.join(dir, 'banesco_localstorage.json');
  let firmaGuardada = '';
  let timer = null;

  async function conCdp(page, fn) {
    const sesion = await page.target().createCDPSession();
    try {
      return await fn(sesion);
    } finally {
      await sesion.detach().catch(() => {});
    }
  }

  async function cookiesDelNavegador(page) {
    return conCdp(page, async (s) => {
      const { cookies } = await s.send('Network.getAllCookies');
      return (cookies || []).filter(esDeBanesco);
    });
  }

  async function respaldarCookies(page, motivo = 'periodico') {
    if (!page || page.isClosed?.()) return false;
    try {
      const actuales = await cookiesDelNavegador(page);
      if (!actuales.length) return false;
      const previo = leerJson(archivoCookies)?.cookies || [];
      const ahora = Date.now() / 1000;
      // Conserva las persistentes que Chrome ya soltó y todavía no vencen.
      const vigentes = previo.filter(
        (c) => !actuales.some((a) => a.name === c.name && a.domain === c.domain && a.path === c.path) && (!c.expires || c.expires > ahora),
      );
      const todas = [...actuales, ...vigentes];
      const firma = firmaCookies(todas);
      if (firma === firmaGuardada) return false;
      escribirAtomico(archivoCookies, { guardado: new Date().toISOString(), motivo, cookies: todas });
      firmaGuardada = firma;
      log(`Cookies respaldadas (${todas.length}) · ${motivo}`);
      return true;
    } catch (err) {
      log(`No se pudieron respaldar las cookies: ${err.message}`);
      return false;
    }
  }

  async function reponerCookies(page) {
    const respaldo = leerJson(archivoCookies)?.cookies || [];
    if (!respaldo.length) return 0;
    const actuales = await cookiesDelNavegador(page).catch(() => []);
    const clave = (c) => `${c.name}|${c.domain}|${c.path}`;
    const presentes = new Set(actuales.map(clave));
    const faltantes = respaldo.filter((c) => !presentes.has(clave(c)) && !COOKIE_DE_SESION.test(c.name));
    if (!faltantes.length) return 0;
    try {
      await conCdp(page, (s) =>
        s.send('Network.setCookies', {
          cookies: faltantes.map(({ name, value, domain, path: p, expires, httpOnly, secure, sameSite }) => ({
            name,
            value,
            domain,
            path: p,
            expires,
            httpOnly,
            secure,
            sameSite,
          })),
        }),
      );
      log(`Cookies repuestas (${faltantes.length})`);
      return faltantes.length;
    } catch (err) {
      log(`No se pudieron reponer las cookies: ${err.message}`);
      return 0;
    }
  }

  async function respaldarLocalStorage(page) {
    try {
      const datos = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
      if (!Object.keys(datos).length) return false;
      escribirAtomico(archivoStorage, { guardado: new Date().toISOString(), datos });
      return true;
    } catch {
      return false;
    }
  }

  async function reponerLocalStorage(page) {
    const datos = leerJson(archivoStorage)?.datos;
    if (!datos || !Object.keys(datos).length) return 0;
    try {
      await page.evaluate((d) => {
        for (const [k, v] of Object.entries(d)) if (!(k in localStorage)) localStorage.setItem(k, v);
      }, datos);
      return Object.keys(datos).length;
    } catch {
      return 0;
    }
  }

  function iniciarRespaldoPeriodico(page, ms = 60000) {
    clearInterval(timer);
    timer = setInterval(() => respaldarCookies(page).catch(() => {}), ms);
    timer.unref?.();
  }

  function detener() {
    clearInterval(timer);
    timer = null;
  }

  return {
    respaldarCookies,
    reponerCookies,
    respaldarLocalStorage,
    reponerLocalStorage,
    iniciarRespaldoPeriodico,
    detener,
    archivoCookies,
    archivoStorage,
  };
}
