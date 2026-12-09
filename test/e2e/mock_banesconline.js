// Réplica mínima de BanescOnline para probar el worker de pagos de punta a punta.
// Reproduce: login en 2 pasos, panel con menú, formulario de Terceros en Banesco dentro de un iframe,
// wizard (Aceptar → Confirmar → COE) y comprobante. Registra lo que el worker envió.
import http from 'node:http';

export function iniciarMock({ coeValida = '12345678', puerto = 0 } = {}) {
  const recibidos = [];
  const pag = (cuerpo, extra = '') => `<!doctype html><html><head><meta charset="utf-8">${extra}</head><body>${cuerpo}</body></html>`;

  const LOGIN = pag(`
    <div id="paso1"><input id="txtUsuario"><button id="bAceptar" onclick="document.getElementById('paso1').style.display='none';document.getElementById('paso2').style.display='block'">Aceptar</button></div>
    <div id="paso2" style="display:none"><input id="txtClave" type="password" onkeydown="if(event.key==='Enter'){location.href='/mantis/Website/default.aspx?u='+encodeURIComponent(document.getElementById('txtUsuario').value)+'&c='+encodeURIComponent(this.value)}"></div>`);

  const DEFAULT = pag(`
    <button id="btnInicio">Inicio</button><button id="ctl00_ListMenuBtn" onclick="document.getElementById('menu').style.display='block'">Menú</button>
    <ul id="menu" style="display:none"><li><a href="#" onclick="document.getElementById('sub').style.display='block';return false">Transferencias</a>
      <ul id="sub" style="display:none"><li onclick="document.getElementById('app').src='/mantis/Website/tercerosbanesco.aspx'">Terceros en Banesco</li></ul></li></ul>
    <iframe id="app" style="width:900px;height:600px" src="about:blank"></iframe>`);

  const TERCEROS = pag(`
    <div id="f1">
      <select id="ctl00_cp_wz_ddlCuentaDebitar"><option value="">Seleccione</option><option value="A">Cuenta Ahorro 0134-****-1111</option><option value="C">Cuenta Corriente 0134-****-5394</option></select>
      <select id="ctl00_cp_wz_ddlNac"><option>V</option><option>E</option><option>J</option><option>G</option><option>P</option></select>
      <input id="ctl00_cp_wz_txtCedula"><input id="ctl00_cp_wz_txtCuentaTransferir"><input id="ctl00_cp_wz_txtMonto">
      <input id="ctl00_cp_wz_txtConcepto"><input id="ctl00_cp_wz_txtAlias">
      <button id="ctl00_cp_wz_StartNavigationTemplateContainerID_btnNext1" onclick="paso2()">Aceptar</button>
    </div>
    <div id="f2" style="display:none"><p id="resumen"></p><button id="ctl00_cp_wz_StepNavigationTemplateContainerID_btnNext" onclick="paso3()">Confirmar</button></div>
    <div id="f3" style="display:none"><input id="ctl00_cp_wz_validarCoe_wzCoeOtp_txtCoeOtp"><button id="ctl00_cp_wz_FinishNavigationTemplateContainerID_btnFinishComp" onclick="pagar()">Aceptar pago</button><p id="err"></p></div>
    <div id="f4" style="display:none"><div id="divComprobante" style="padding:20px;border:1px solid #333">COMPROBANTE Ref <span id="ref"></span></div><button id="ctl00_cp_wz_CRbo_btnReg" onclick="location.reload()">Regresar</button></div>
    <script>
      const v = (id) => document.getElementById(id).value;
      let datos = {};
      function paso2(){ datos = { origen: v('ctl00_cp_wz_ddlCuentaDebitar'), tipo: v('ctl00_cp_wz_ddlNac'), cedula: v('ctl00_cp_wz_txtCedula'), cuenta: v('ctl00_cp_wz_txtCuentaTransferir'), monto: v('ctl00_cp_wz_txtMonto'), concepto: v('ctl00_cp_wz_txtConcepto') };
        if(!datos.cedula||!datos.cuenta||!datos.monto){ return; }
        document.getElementById('f1').style.display='none'; document.getElementById('f2').style.display='block'; document.getElementById('resumen').textContent = JSON.stringify(datos); }
      function paso3(){ document.getElementById('f2').style.display='none'; document.getElementById('f3').style.display='block'; }
      async function pagar(){ const coe = v('ctl00_cp_wz_validarCoe_wzCoeOtp_txtCoeOtp');
        const r = await fetch('/registrar', { method:'POST', body: JSON.stringify({ ...datos, coe }) }).then(x=>x.json());
        if(!r.ok){ document.getElementById('err').textContent = 'Clave de operaciones especiales inválida'; return; }
        document.getElementById('f3').style.display='none'; document.getElementById('f4').style.display='block'; document.getElementById('ref').textContent = r.ref; }
    </script>`);

  const servidor = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/registrar') {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        const d = JSON.parse(b);
        const ok = d.coe === coeValida;
        if (ok) recibidos.push(d);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok, ref: ok ? `0000${recibidos.length}` : null }));
      });
      return;
    }
    const html = { '/mantis/Website/Login.aspx': LOGIN, '/mantis/Website/default.aspx': DEFAULT, '/mantis/Website/tercerosbanesco.aspx': TERCEROS }[url.pathname];
    if (url.pathname === '/mantis/Website/default.aspx') recibidos.login = { usuario: url.searchParams.get('u'), clave: url.searchParams.get('c') };
    res.writeHead(html ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html || 'no');
  });
  return new Promise((r) =>
    servidor.listen(puerto, '127.0.0.1', () => r({ url: `http://127.0.0.1:${servidor.address().port}`, recibidos, cerrar: () => servidor.close() })),
  );
}
