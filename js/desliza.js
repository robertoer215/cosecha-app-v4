// Gesto «desliza para…»: arrastrar la perilla hasta el final de su pista cumple la
// acción; un toque suelto no hace nada. Lo comparten Entrenar (.en-desliza: empezar,
// terminar, descartar) y Diario (.dia-desliza: escanear). La pista recibe --x (px) y
// --p (0 a 1) para que el CSS mueva la perilla y llene el fondo. El teclado y los
// lectores de pantalla los resuelve cada módulo con su propio clic.

const registro = [];   // { selector, alCumplir }
let arrastre = null;   // { pista, alCumplir, x0, x, max }

function poner(pista, x, max) {
  pista.style.setProperty('--x', `${x}px`);
  pista.style.setProperty('--p', max > 0 ? x / max : 0);
}

function soltar(completo) {
  if (!arrastre) return;
  const { pista, alCumplir, x, max } = arrastre;
  arrastre = null;
  pista.classList.remove('desliza-toma');
  if (completo && max > 0 && x >= max * 0.92) {
    poner(pista, max, max);
    // 160 ms: deja ver la perilla llegar al final. `volver` la regresa al inicio
    // (para quien no repinta la pantalla al cumplir).
    setTimeout(() => alCumplir(pista, () => poner(pista, 0, max)), 160);
  } else poner(pista, 0, max);
}

// `selector` es el de la perilla (un <button> hijo directo de la pista).
export function conectarDesliza(selector, alCumplir) {
  if (typeof document === 'undefined') return;   // los tests importan los módulos en Node
  if (!registro.length) {
    document.addEventListener('pointerdown', e => {
      const r = registro.find(x => e.target.closest?.(x.selector));
      if (!r) return;
      const perilla = e.target.closest(r.selector);
      const pista = perilla.parentElement;
      arrastre = { pista, alCumplir: r.alCumplir, x0: e.clientX, x: 0, max: pista.clientWidth - perilla.offsetWidth - 8 };
      pista.classList.add('desliza-toma');
      perilla.setPointerCapture?.(e.pointerId);
    });
    document.addEventListener('pointermove', e => {
      if (!arrastre) return;
      arrastre.x = Math.max(0, Math.min(arrastre.max, e.clientX - arrastre.x0));
      poner(arrastre.pista, arrastre.x, arrastre.max);
    });
    document.addEventListener('pointerup', () => soltar(true));
    document.addEventListener('pointercancel', () => soltar(false));
  }
  registro.push({ selector, alCumplir });
}
