// ─────────────────────────────────────────────────────────────────────────────
// ESCÁNER DE CÓDIGO DE BARRAS — abre la cámara, lee EAN/UPC y devuelve el número.
//
// La base de productos (data/codigos.json: Open Food Facts filtrado a México
// por scripts/codigos_off.py) viaja DENTRO de la app: el código leído nunca
// sale del teléfono, igual que el resto de los datos.
//
// El lector (js/vendor/zxing.min.js, @zxing/library, Apache-2.0) se carga solo
// la primera vez que se abre la cámara. Las funciones puras de arriba se
// prueban en tests/escaner.test.mjs; el DOM empieza en abrirEscaner().
// ─────────────────────────────────────────────────────────────────────────────

// UPC-A (12 dígitos) se guarda como EAN-13 con un 0 al frente, igual que en
// scripts/codigos_off.py: así un mismo producto tiene una sola llave.
export function normalizarCodigo(c) {
  const s = String(c ?? '').trim();
  if (!/^\d{8,14}$/.test(s)) return null;
  return s.length === 12 ? '0' + s : s;
}

// Fila compacta de codigos.json → alimento con la forma de alimentos.json
// (valores por 100 g), para que el Diario lo trate como cualquier otro.
export function alimentoDeCodigo(codigo, fila) {
  if (!Array.isArray(fila)) return null;
  const [nombre, marca, kcal, p, c, g, porcion] = fila;
  const conMarca = marca && !nombre.toLowerCase().includes(marca.toLowerCase());
  return {
    id: 'COD-' + codigo,
    nombre: conMarca ? `${nombre} · ${marca}` : nombre,
    kcal,
    proteina_g: p,
    carbohidratos_g: c,
    grasa_g: g,
    porciones: porcion > 0 ? [{ nombre: `1 porción (${porcion} g)`, g: porcion }] : [],
    fuente: 'Open Food Facts',
    licencia: 'ODbL 1.0'
  };
}

// ── DOM ──────────────────────────────────────────────────────────────────────

let zxingPromesa = null;

function cargarZXing() {
  if (globalThis.ZXing) return Promise.resolve(globalThis.ZXing);
  zxingPromesa ??= new Promise((ok, mal) => {
    const s = document.createElement('script');
    s.src = 'js/vendor/zxing.min.js';
    s.onload = () => ok(globalThis.ZXing);
    // Promesa a null: el siguiente toque vuelve a intentarlo.
    s.onerror = () => { zxingPromesa = null; s.remove(); mal(new Error('lector')); };
    document.head.appendChild(s);
  });
  return zxingPromesa;
}

function textoError(err) {
  if (err?.name === 'NotAllowedError') return 'Cosecha no tiene permiso para usar la cámara. Actívalo en Ajustes y vuelve a intentar.';
  if (err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError') return 'No encontramos una cámara en este dispositivo.';
  if (err?.message === 'lector') return 'No se pudo cargar el lector. Revisa tu conexión y vuelve a intentar.';
  return 'No se pudo abrir la cámara.';
}

// Abre la cámara a pantalla completa. Al leer un código válido apaga la
// cámara, cierra la capa y llama alLeer(codigo). Cancelar o Esc solo cierra.
// Si la cámara falla (sin permiso, sin cámara, sin https) la capa no se queda
// en un callejón: ofrece escribir el código, que sigue la misma ruta.
export function abrirEscaner({ alLeer }) {
  const previo = document.activeElement;
  const capa = document.createElement('div');
  capa.className = 'esc-capa';
  capa.setAttribute('role', 'dialog');
  capa.setAttribute('aria-modal', 'true');
  capa.setAttribute('aria-label', 'Escanear código de barras');
  capa.innerHTML = `<video class="esc-video" playsinline muted autoplay></video>
    <div class="esc-marco" aria-hidden="true"></div>
    <div class="esc-pie">
      <p class="esc-msg" role="status" aria-live="polite">Abriendo la cámara…</p>
      <form class="esc-manual" hidden novalidate>
        <label for="esc-codigo">Escribir el código</label>
        <div class="esc-manual-fila">
          <input type="text" id="esc-codigo" inputmode="numeric" pattern="[0-9]*" maxlength="14" autocomplete="off" placeholder="Los números bajo las barras">
          <button type="submit" class="btn btn-main">Buscar</button>
        </div>
        <p class="esc-ayuda">En iPhone: Ajustes › Safari › Cámara › Permitir</p>
      </form>
      <button type="button" class="btn esc-cerrar">Cancelar</button>
      <p class="esc-credito">Datos de productos: Open Food Facts (ODbL)</p>
    </div>`;
  document.body.appendChild(capa);
  const msg = capa.querySelector('.esc-msg');
  const video = capa.querySelector('video');
  const btnCerrar = capa.querySelector('.esc-cerrar');
  let lector = null;
  let stream = null;
  let cerrado = false;

  function cerrar() {
    if (cerrado) return;
    cerrado = true;
    try { lector?.reset(); } catch { /* el lector ya estaba apagado */ }
    // Por si el lector no llegó a tomar el stream: la cámara no se queda prendida.
    stream?.getTracks().forEach(t => t.stop());
    document.removeEventListener('keydown', tecla);
    capa.remove();
    previo?.focus?.({ preventScroll: true });
  }
  function tecla(e) { if (e.key === 'Escape') cerrar(); }
  document.addEventListener('keydown', tecla);
  btnCerrar.addEventListener('click', cerrar);
  btnCerrar.focus();

  const manual = capa.querySelector('.esc-manual');
  const campo = capa.querySelector('#esc-codigo');
  function sinCamara(texto) {
    if (cerrado) return;
    msg.textContent = texto;
    capa.classList.add('esc-sin-camara');
    manual.hidden = false;
  }
  manual.addEventListener('submit', e => {
    e.preventDefault();
    const codigo = normalizarCodigo(campo.value);
    if (!codigo) {
      campo.setAttribute('aria-invalid', 'true');
      msg.textContent = 'Escribe solo los números del código (de 8 a 14 dígitos).';
      campo.focus();
      return;
    }
    cerrar();
    alLeer(codigo);
  });

  if (!navigator.mediaDevices?.getUserMedia) {
    sinCamara('Este navegador no deja usar la cámara. Abre Cosecha desde la app o con https.');
    return;
  }
  // Primero el lector y DESPUÉS la cámara: si el lector fallara, la cámara
  // no quedaría prendida sin nadie que la apague.
  let Z = null;
  cargarZXing().then(z => {
    Z = z;
    return cerrado ? null : navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  }).then(s => {
    if (!s) return;
    stream = s;
    if (cerrado) { stream.getTracks().forEach(t => t.stop()); return; }
    const hints = new Map([[Z.DecodeHintType.POSSIBLE_FORMATS,
      [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E]]]);
    lector = new Z.BrowserMultiFormatReader(hints);
    msg.textContent = 'Apunta al código de barras';
    // El callback corre en cada cuadro; sin resultado (lo normal) no hace nada.
    lector.decodeFromStream(stream, video, res => {
      if (!res || cerrado) return;
      const codigo = normalizarCodigo(res.getText());
      if (!codigo) return;
      navigator.vibrate?.(40);
      cerrar();
      alLeer(codigo);
    }).catch(err => sinCamara(textoError(err)));
  }).catch(err => sinCamara(textoError(err)));
}
