// ─────────────────────────────────────────────────────────────────────────────
// DIARIO DE MACROS — la pestaña que comparte meta y registro con Pedir.
//
// El shell (app.js) monta este módulo con initDiario({ raiz, getMeta }) la
// primera vez que se abre la pestaña, y llama refrescar() al volver a ella:
// el almacén pudo cambiar desde Pedir (un plato añadido al diario) y aquí se
// relee entero en vez de adivinar qué cambió.
//
// Reglas de la casa que este módulo respeta a rajatabla:
// - La meta POR COMIDA llega por getMeta() (calcularMeta()/manual, cacheada en
//   el almacén). Aquí no hay fórmulas de meta: metaDelDia() solo multiplica por
//   el número de comidas, igual que hace la pantalla Hoy.
// - Las kcal MOSTRADAS se derivan SIEMPRE 4P+4C+9G al pintar (kcalDerivada):
//   es la misma regla con la que se construye la meta, así el "te quedan X"
//   cuadra por construcción. kcalFuente (la etiqueta) es dato de respaldo y
//   solo asoma cuando difiere de la derivada en más de un 15 %.
// - localStorage se toca SOLO a través de js/almacen.js, y cada mutación
//   produce un estado nuevo que se persiste con guardar().
//
// La base de alimentos (data/alimentos.json, valores por 100 g) se carga UNA
// vez, al abrir el buscador por primera vez, y el índice vive en memoria: el
// buscador no toca la red al teclear. Si el archivo no está, el buscador lo
// dice y los recientes (que salen del propio diario) siguen funcionando.
//
// Las funciones de arriba del archivo son puras y están testeadas en
// tests/diario.test.mjs; el DOM empieza donde dice "ESTADO DE LA UI". Nada
// fuera de initDiario()/refrescar() toca document: los tests importan este
// módulo en Node, sin navegador.
// ─────────────────────────────────────────────────────────────────────────────

import * as almacen from './almacen.js';
// El mismo ±4 g por macro con el que el resumen de Pedir pinta "En tu meta":
// un diario que marcara "fuera" con otro umbral contradiría a la otra pestaña.
import { UMBRAL_G } from './calc.js';

// Las cuatro franjas, en su orden de render (el mismo del almacén).
const COMIDAS = ['desayuno', 'comida', 'cena', 'colaciones'];
const COMIDA_LBL = { desayuno: 'Desayuno', comida: 'Comida', cena: 'Cena', colaciones: 'Colaciones' };
// Un icono por comida: le da carácter al día sin texto de más (amanecer,
// sol, luna, fruta). Trazo 1.8 como la tabbar; decorativos (aria-hidden).
const COMIDA_ICO = {
  desayuno: '<path d="M4 18h16M7 18a5 5 0 0 1 10 0M12 7v3M5.6 10.6l1.8 1.8M18.4 10.6l-1.8 1.8"/>',
  comida: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4"/>',
  cena: '<path d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z"/>',
  colaciones: '<path d="M12 8c-3-2.2-7-1-7 3.5C5 16 8 20 10.5 20c1 0 1-.5 1.5-.5s.5.5 1.5.5C16 20 19 16 19 11.5 19 7 15 5.8 12 8zM12 8c0-2 1-3.5 2.5-4"/>'
};

// El deshacer vive 10 s (con 5 no daba tiempo a encontrarlo) y se cierra al
// cambiar de día o de vista: así no aparece sobre otro día.
const TOAST_MS = 10000;

// ── FUNCIONES PURAS (testeadas con fixtures inline, sin DOM ni red) ──────────

// Minúsculas, sin acentos y con los espacios colapsados: "Plátano  TABASCO"
// y "platano tabasco" son la misma consulta. NFD separa la letra de su tilde
// y el rango U+0300–U+036F borra solo la tilde, nunca la letra (la ñ se
// conserva como n+virgulilla → "n": "ñame" se encuentra tecleando "name",
// que es exactamente lo que hace quien no encuentra la ñ en su teclado).
export function normalizarTexto(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// El índice se construye una sola vez por carga de la base: normalizar en
// cada tecleo multiplicaría el trabajo por el número de letras escritas.
// `nombre` queda aparte de `texto` para poder rankear el prefijo del nombre
// por encima del acierto en un sinónimo.
export function construirIndice(alimentos) {
  if (!Array.isArray(alimentos)) return [];
  const indice = [];
  for (const a of alimentos) {
    if (!a || typeof a.nombre !== 'string' || a.nombre === '') continue;
    const nombre = normalizarTexto(a.nombre);
    const sinonimos = Array.isArray(a.sinonimos)
      ? a.sinonimos.map(normalizarTexto).filter(s => s !== '').join(' ')
      : '';
    indice.push({ alimento: a, nombre, texto: sinonimos ? nombre + ' ' + sinonimos : nombre });
  }
  return indice;
}

// Búsqueda local por subcadenas: cada palabra de la consulta tiene que
// aparecer en el nombre o en los sinónimos (AND, no OR: "arroz pollo" no
// debe traer todos los arroces MÁS todos los pollos). El orden premia al
// nombre que EMPIEZA por la consulta, luego al que la contiene, y al final
// los aciertos solo por sinónimo; dentro de cada grupo, alfabético, para que
// el mismo tecleo pinte siempre la misma lista.
// Un principiante escribe en plural ("frijoles", "huevos", "tomates"): la
// palabra también vale sin su -s o -es final.
export function incluyePalabra(texto, p) {
  if (texto.includes(p)) return true;
  if (p.length <= 3) return false;
  return (p.endsWith('es') && texto.includes(p.slice(0, -2))) || (p.endsWith('s') && texto.includes(p.slice(0, -1)));
}

// ── Orden de los resultados: lo común primero ───────────────────────────────
//
// Antes se ordenaba alfabético dentro de cada grupo y lo raro salía primero
// ("huevo" → codorniz y pato; "tortilla" → tres de harina antes que la de
// maíz). Ahora cada resultado se PUNTÚA: que el nombre empiece por lo buscado,
// que sea la variante de uso diario en México, que ya esté cocinado (es lo que
// se registra) y que el nombre sea simple; las variantes raras restan.
const PREFERIDOS = {
  tortilla: ['maiz'], pollo: ['pechuga', 'muslo', 'pierna'],
  // "huevo": el cocido y el revuelto son lo que se registra a diario; después
  // el frito, el crudo y las claras. Codorniz y pato son RAROS.
  huevo: ['entero cocido', 'revuelto', 'entero frito', 'entero crudo', 'clara', 'entero'],
  arroz: ['blanco'], frijol: ['negro', 'pinto', 'bayo', 'de la olla', 'refrito'],
  platano: ['tabasco', 'maduro y semimaduro', 'crudo'], leche: ['entera', 'descremada', 'semidescremada', 'deslactosada'],
  queso: ['panela', 'fresco', 'oaxaca', 'manchego', 'cotija'], carne: ['res', 'molida'],
  res: ['molida', 'bistec', 'arrachera'], pan: ['bolillo', 'blanco', 'integral'],
  avena: ['hojuela'], papa: ['hervida', 'cocida'], atun: ['en agua'], yogur: ['natural', 'griego'],
  cafe: ['negro', 'americano'], manzana: ['cruda'], jitomate: ['crudo'], aguacate: ['crudo'],
  nopal: ['cocido'], pescado: ['tilapia', 'mojarra'], cerdo: ['lomo'], pavo: ['pechuga'],
  // Quien escribe "proteína" busca su whey, no el aislado de soya; "aceite" es
  // el de oliva antes que el de coco.
  proteina: ['suero', 'whey'], aceite: ['oliva', 'vegetal', 'canola', 'aguacate', 'coco']
};
const RAROS = ['codorniz', 'pato', 'ganso', 'polvo', 'deshidratad', 'liofiliz', 'enlatad', 'de lata',
  'refrigerad', 'empacad', 'larga vida', 'restaurante', 'comida rapida', 'comercial', 'para bebe',
  'great northern', 'cranberry', 'enharinad', 'tipo de grasa sin especificar', 'fortificad', 'concentrad',
  // En México "plátano" es el Tabasco: el macho sube solo si se escribe.
  'macho'];
// Granos y legumbres se registran COCIDOS: «frijol negro crudo · 677 kcal la
// taza» junto a los cocidos confundía. El crudo sube solo si se escribe.
const GRANO = /frijol|arroz|lenteja|garbanzo|avena|haba|alubia|quinoa|pasta|espagueti|fideo|cebada|soya/;
const raizPalabra = w => w.replace(/(es|s)$/, '');

export function puntuar(item, palabras, q) {
  const n = item.nombre;
  const primera = n.split(/[\s,()]+/)[0];
  const alInicioDePalabra = w => (' ' + n.replace(/[,()]/g, ' ')).includes(' ' + raizPalabra(w));
  let p = 0;
  // Empezar por lo buscado vale lo mismo en singular que en plural: con
  // "huevos", «Huevos rancheros» no debe adelantar a «Huevo entero cocido».
  if (n.startsWith(q) || (palabras.length === 1 && raizPalabra(primera) === raizPalabra(q))) p += 60;
  else if (palabras.some(w => raizPalabra(primera) === raizPalabra(w))) p += 50;
  else if (palabras.every(alInicioDePalabra)) p += 30;
  else if (palabras.every(w => incluyePalabra(n, w))) p += 15;
  for (const w of palabras) {
    const pref = PREFERIDOS[raizPalabra(w)] || PREFERIDOS[w];
    // El orden de la lista importa: la primera variante es la más común.
    const i = pref ? pref.findIndex(t => n.includes(t)) : -1;
    if (i >= 0) p += Math.max(12, 32 - i * 8);
  }
  for (const r of RAROS) if (n.includes(r) && !q.includes(r.slice(0, 5))) p -= 20;
  // El alimento SOLO va primero: lo que viene "con" otra cosa (arroz con
  // aceite, frijoles con carne) baja; "con piel", "con hueso", "con cáscara"
  // describen la pieza misma y no cuentan.
  if (/ con (?!piel|hueso|cascara)/.test(n) && !q.includes(' con ')) p -= 18;
  const est = item.alimento?.estado;
  if (est === 'cocido' || est === 'listo para comer') p += 6;
  if ((est === 'crudo' || /\bcrud[oa]s?\b/.test(n)) && GRANO.test(n) && !q.includes('crud')) p -= 45;
  // A igual pieza, la versión «sin piel» es la que se registra (pechuga).
  if (n.includes('sin piel')) p += 4;
  // Lo entre paréntesis aclara, no alarga: «Leche entera (3.25% grasa)» es
  // tan simple como «Leche entera». Un nombre compuesto («revuelto u omelet»)
  // va detrás del simple.
  p -= Math.min(20, n.replace(/\s*\([^)]*\)/g, '').length / 6);
  if (/ u /.test(n)) p -= 8;
  return p;
}

export function buscar(indice, consulta, limite = 20) {
  const q = normalizarTexto(consulta);
  if (q === '') return [];
  const palabras = q.split(' ');
  return indice
    .filter(item => palabras.every(p => incluyePalabra(item.texto, p)))
    .map(item => ({ item, p: puntuar(item, palabras, q) }))
    .sort((a, b) => b.p - a.p || a.item.nombre.localeCompare(b.item.nombre))
    .slice(0, limite)
    .map(x => x.item.alimento);
}

// Los resultados en tres secciones, en el orden en que se buscan: primero el
// ALIMENTO (la tortilla), luego los PLATILLOS que lo llevan (los tacos) y al
// final lo del menú COSECHA. Así "pollo" no abre con un guisado.
export function seccionDe(alimento) {
  const g = alimento?.grupo || '';
  if (/carta cosecha/i.test(g) || /cosecha/i.test(alimento?.fuente || '')) return 'cosecha';
  if (/platillos/i.test(g)) return 'platillos';
  return 'alimentos';
}

// Palabras con las que se pide un PLATILLO. Si la búsqueda no trae ninguna,
// se busca un alimento y solo se enseñan alimentos.
const PALABRAS_PLATILLO = ['taco', 'tamal', 'enchilad', 'quesadill', 'torta', 'sopa', 'mole', 'pozole',
  'burrito', 'chilaquil', 'guisad', 'tostada', 'gordita', 'sope', 'huarache', 'flauta', 'caldo', 'tinga',
  'barbacoa', 'pastor', 'carnitas', 'birria', 'menudo', 'ensalada', 'sandwich', 'hamburguesa', 'pizza',
  'molletes', 'chile relleno', 'enfrijolad', 'entomatad', 'picadillo', 'albondiga', 'milanesa', 'cosecha'];
export function pidePlatillo(consulta) {
  const q = normalizarTexto(consulta);
  return PALABRAS_PLATILLO.some(w => q.includes(w));
}

export function buscarAgrupado(indice, consulta) {
  const todos = buscar(indice, consulta, 400);
  const out = { alimentos: [], platillos: [], cosecha: [] };
  for (const a of todos) out[seccionDe(a)].push(a);
  return out;
}

// Sin resultados con la consulta entera («tacos al pastor»), se van quitando
// palabras hasta que algo aparezca («tacos»): primero las vacías (al, de…),
// luego de una en una, prefiriendo conservar las primeras. Devuelve la
// consulta que sí encontró algo y sus resultados, o null.
const VACIAS = new Set(['a', 'al', 'con', 'de', 'del', 'el', 'en', 'la', 'las', 'los', 'y']);
export function buscarParcial(indice, consulta) {
  // shortcut: solo las 5 primeras palabras (31 combinaciones); nadie busca más.
  const palabras = normalizarTexto(consulta).split(' ').filter(w => w && !VACIAS.has(w)).slice(0, 5);
  const bits = m => m.toString(2).replace(/0/g, '').length;
  const mascaras = Array.from({ length: (1 << palabras.length) - 1 }, (_, i) => i + 1)
    .sort((a, b) => bits(b) - bits(a) || a - b);
  for (const m of mascaras) {
    const q = palabras.filter((_, i) => m & (1 << i)).join(' ');
    const grupos = buscarAgrupado(indice, q);
    if (grupos.alimentos.length || grupos.platillos.length || grupos.cosecha.length) return { consulta: q, grupos };
  }
  return null;
}

// Macros de una cantidad concreta de un alimento de la base (valores por
// 100 g). Sin porción, `cantidad` son gramos; con porción, `cantidad` es el
// número de porciones (1.5 tazas) y los gramos se derivan de porcion.g.
// Redondeo a 1 decimal: es la resolución con la que el almacén guarda y
// suficiente para que una suma de 20 entradas no arrastre basura binaria.
// kcalFuente se escala igual: es la etiqueta de la base, guardada como dato.
export function macrosDeCantidad(alimento, cantidad, porcion = null) {
  const n = Number.isFinite(cantidad) && cantidad > 0 ? cantidad : 0;
  const gramos = porcion && Number.isFinite(porcion.g) ? n * porcion.g : n;
  const f = gramos / 100;
  const r1 = x => Math.round((Number(x) || 0) * f * 10) / 10;
  return {
    gramos: Math.round(gramos * 10) / 10,
    macros: {
      prot: r1(alimento.proteina_g),
      carb: r1(alimento.carbohidratos_g),
      gras: r1(alimento.grasa_g),
      kcalFuente: r1(alimento.kcal)
    }
  };
}

const UNIDAD_NATURAL = /\b(pieza|unidad|rebanada|huevo|filete|tortilla|bolillo|telera|taco|tamal|chico|chica|mediano|mediana|grande|vaso|botella)\b/i;

// El − / + de la cantidad salta al múltiplo vecino del paso (de 78 g baja a 70
// y sube a 80) y nunca baja del primer paso: para menos que eso se escribe el
// número. Un campo vacío cuenta como 0.
export function cantidadVecina(cantidad, paso, sube) {
  const c = Number.isFinite(cantidad) && cantidad > 0 ? cantidad : 0;
  const n = sube ? Math.floor(c / paso + 1e-9) * paso + paso : Math.ceil(c / paso - 1e-9) * paso - paso;
  return Math.max(paso, Math.round(n * 100) / 100);
}

// Paso del − / +: de 1 en 1 si la medida es una pieza (huevo, tortilla, taco),
// media porción en el resto de medidas caseras, 10 g (o ml) en gramos.
export function pasoDe(porcion) {
  return porcion ? (UNIDAD_NATURAL.test(porcion.nombre || '') ? 1 : 0.5) : 10;
}

// Aviso (no bloqueo) de porción irreal: «11.5 tazas» o «101700 g» eran dedazos
// que entraban al diario sin que nadie preguntara. '' si la porción es normal.
const miles = n => String(Math.round(n)).replace(/\B(?=(\d{3})+$)/g, '\u00a0');
export function avisoPorcion(kcal, gramos) {
  if (kcal > 1500) return `¿Seguro? Son ${miles(kcal)} kcal en un solo alimento`;
  if (gramos > 2000) return `¿Seguro? Son ${miles(gramos)} g en un solo alimento`;
  return '';
}

// «Solo sé las calorías»: reparto estándar 20 % proteína, 50 % carbos, 30 %
// grasa. La grasa se lleva el resto del redondeo para que las kcal mostradas
// (4P+4C+9G) sean las que se teclearon y no una más o una menos.
export function macrosDeKcal(kcal) {
  const k = Number.isFinite(kcal) && kcal > 0 ? kcal : 0;
  const r1 = x => Math.round(x * 10) / 10;
  const prot = r1(k * 0.20 / 4);
  const carb = r1(k * 0.50 / 4);
  return { prot, carb, gras: Math.max(0, r1((k - 4 * prot - 4 * carb) / 9)) };
}

// LA regla de las kcal mostradas: 4P + 4C + 9G, la misma con la que la meta
// se deriva de sus macros. Ningún otro sitio del módulo multiplica 4/4/9.
// Devuelve el número crudo; quien pinta redondea.
export function kcalDerivada(m) {
  return 4 * (Number(m?.prot) || 0) + 4 * (Number(m?.carb) || 0) + 9 * (Number(m?.gras) || 0);
}

// Suma un día del diario: total y subtotal por comida, con la kcal derivada
// del TOTAL de macros (no de la suma de kcal por entrada: así total y barras
// cuadran siempre entre sí). Tolera día ausente o franjas que falten.
export function sumarDia(dia) {
  const total = { prot: 0, carb: 0, gras: 0, kcal: 0, comidas: {} };
  for (const c of COMIDAS) {
    const sub = { prot: 0, carb: 0, gras: 0, kcal: 0 };
    const lista = dia && Array.isArray(dia[c]) ? dia[c] : [];
    for (const e of lista) {
      sub.prot += e.macros.prot;
      sub.carb += e.macros.carb;
      sub.gras += e.macros.gras;
    }
    sub.kcal = kcalDerivada(sub);
    total.comidas[c] = sub;
    total.prot += sub.prot;
    total.carb += sub.carb;
    total.gras += sub.gras;
  }
  total.kcal = kcalDerivada(total);
  return total;
}

// La meta del DÍA a partir de la meta POR COMIDA que entrega getMeta().
// - origen 'formula' o 'manual_dia': meta × meta.comidas (el usuario ya dijo
//   cuántas comidas al repartir su meta).
// - origen 'manual_comida': la meta llegó ya por comida (comidas = 1) y NADIE
//   ha dicho cuántas comidas hace al día → hace falta perfil.comidasDiario.
//   Sin él se devuelve { pendiente: true } y la UI lo pregunta UNA vez.
// Aquí no se calcula ninguna meta: solo se multiplica la que ya existe.
export function metaDelDia(meta, perfil) {
  if (!meta || !Number.isFinite(meta.prot)) return null;
  let n;
  if (meta.origen === 'manual_comida') {
    n = perfil && Number.isFinite(perfil.comidasDiario) && perfil.comidasDiario > 0
      ? perfil.comidasDiario
      : null;
    if (n === null) return { pendiente: true };
  } else {
    n = Number.isFinite(meta.comidas) && meta.comidas > 0 ? meta.comidas : 1;
  }
  return { kcal: meta.kcal * n, prot: meta.prot * n, carb: meta.carb * n, gras: meta.gras * n, n };
}

// Lo que falta o lo que sobra, dicho en palabras: «faltan 40 g», «en tu meta»
// (el mismo ±4 g con el que Pedir pinta "En tu meta") o «+49 g». Pasarse no es
// una alarma: va con «+», sin trama ni cambio de color (decisión de Roberto).
// `promedio`: en «Tu semana» no falta nada por comer (son días ya pasados):
// se dice «debajo de tu meta» / «sobre tu meta».
export function estadoMacro(valor, meta, unidad, promedio = false) {
  const dif = Math.round(valor) - Math.round(meta);
  const umbral = unidad === 'g' ? UMBRAL_G : UMBRAL_G * 17; // ±4 g ↔ ±68 kcal (4·4+4·4+9·4)
  if (dif > umbral) return promedio ? `${dif} ${unidad} sobre tu meta` : `+${dif} ${unidad}`;
  if (dif < -umbral) return promedio ? `${-dif} ${unidad} debajo de tu meta` : `faltan ${-dif} ${unidad}`;
  return 'en tu meta';
}

// «Tu semana»: kcal de cada uno de los 7 días y el promedio de los días CON
// registro. HOY sigue en curso: no entra al promedio si hay otro día con
// registro (medio día comido hundía el promedio y decía «faltan»).
export function resumenSemana(diario, dias, hoy) {
  const filas = dias.map(f => {
    const s = sumarDia(diario?.[f]);
    return { fecha: f, prot: s.prot, carb: s.carb, gras: s.gras, kcal: s.kcal, conRegistro: !!(s.prot || s.carb || s.gras) };
  });
  const con = filas.filter(d => d.conRegistro);
  const sinHoy = con.filter(d => d.fecha !== hoy);
  const usados = sinHoy.length ? sinHoy : con;
  const prom = { prot: 0, carb: 0, gras: 0 };
  for (const d of usados) for (const k of ['prot', 'carb', 'gras']) prom[k] += d[k] / usados.length;
  prom.kcal = kcalDerivada(prom);
  return { filas, prom, n: usados.length, hoyExcluido: sinHoy.length > 0 && con.length > sinHoy.length, soloHoy: con.length === 1 && !sinHoy.length };
}

// Calendario del mes (5-dic-2026): ¿el día cumplió la meta? «En tu meta» = kcal
// dentro de ±10 % de la meta del día; quedarse corto o pasarse de más cuenta como
// fuera. Sin meta solo se sabe si hubo registro.
export const TOLERANCIA_DIA = 0.10;
export function veredictoDia(dia, metaKcal) {
  const s = sumarDia(dia);
  if (!(s.prot || s.carb || s.gras)) return { estado: 'sin', kcal: 0, dif: 0 };
  if (!(metaKcal > 0)) return { estado: 'registro', kcal: s.kcal, dif: 0 };
  const dif = s.kcal - metaKcal;
  return { estado: Math.abs(dif) <= metaKcal * TOLERANCIA_DIA ? 'meta' : 'fuera', kcal: s.kcal, dif };
}

// Semanas de un mes (mes 1–12) en fechas ISO, domingo primero como «Tu semana»
// de Hoy. null = hueco antes del día 1 o después del último.
export function semanasDelMes(anio, mes) {
  const pad = n => String(n).padStart(2, '0');
  const celdas = Array(new Date(anio, mes - 1, 1).getDay()).fill(null);
  const total = new Date(anio, mes, 0).getDate();
  for (let d = 1; d <= total; d++) celdas.push(`${anio}-${pad(mes)}-${pad(d)}`);
  while (celdas.length % 7) celdas.push(null);
  const semanas = [];
  for (let i = 0; i < celdas.length; i += 7) semanas.push(celdas.slice(i, i + 7));
  return semanas;
}

// Suma días a una fecha ISO en hora LOCAL: el Date local absorbe el cambio de
// mes/año y hoyISO() la vuelve a formatear con la misma regla del almacén.
function sumarDias(fechaISO, delta) {
  const [a, m, d] = fechaISO.split('-').map(Number);
  return almacen.hoyISO(new Date(a, m - 1, d + delta).getTime());
}

// ── ESTADO DE LA UI (de aquí para abajo hay DOM) ─────────────────────────────

let raiz = null;            // la <section> que el shell nos presta
let raizCableada = null;    // contra doble init: los listeners se cuelgan una vez
let getMeta = null;         // la meta POR COMIDA, siempre del shell
let estado = null;          // snapshot del almacén; cada mutación lo reemplaza
let fecha = '';             // día visible ('YYYY-MM-DD')
let vista = 'dia';          // 'dia' | 'buscar' | 'detalle' | 'semana' | 'calendario'
let mesCal = '';            // mes visible en el calendario ('YYYY-MM')

// Buscador
let base = null;            // lista de alimentos (por 100 g) o null
let indice = [];            // índice normalizado en memoria
let baseError = false;      // fetch fallido → "Base de alimentos no disponible"
let basePromesa = null;     // la carga corre UNA vez; se resetea solo si falló
let consulta = '';
let comidaDestino = 'comida';
let enfocarBuscador = false;
let chipPorId = new Map();  // id → última entrada, para los chips de recientes

// Detalle (alta o edición de una entrada)
let det = null;

// Toast de deshacer: una sola acción viva a la vez; la nueva pisa a la vieja.
let toastTimer = null;
let deshacerFn = null;
let cambiarFn = null;       // «Cambiar»: abre en edición lo recién agregado

// "Tus datos"
let datosAbierto = false;
let importPendiente = null; // estado ya migrado, esperando confirmación
let importError = '';
let importOk = false;
let fallaGuardado = false;  // guardar() devolvió false: se avisa, no se rompe

const esc = s => String(s).replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
// Cifras sin basura binaria: 1 decimal si lo hay, entero si no.
const fmt1 = n => String(Math.round(n * 10) / 10);
// «Prot 6.3 · Carb 0.6 · Grasa 5.3 g»: «P6.3 C0.6 G5.3» no lo entendía quien empieza.
const txtMacros = (m, f = fmt1) => `Prot ${f(m.prot)} · Carb ${f(m.carb)} · Grasa ${f(m.gras)} g`;
const ICO_CAL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>';
const CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';
const MAS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

function persistir() {
  // Escritura por INJERTO sobre el estado fresco del disco: este módulo solo
  // es dueño del diario, de recientes.alimentos y de perfil.comidasDiario.
  // Guardar el snapshot entero pisaría lo que Pedir o Entrenar escribieron
  // desde su pestaña (la pérdida de datos que cazó la auditoría).
  const r = almacen.actualizar(e => ({
    ...e,
    diario: estado.diario,
    recientes: { ...e.recientes, alimentos: estado.recientes.alimentos },
    perfil: e.perfil
      ? { ...e.perfil, comidasDiario: estado.perfil?.comidasDiario ?? e.perfil.comidasDiario }
      : estado.perfil
  }));
  estado = r.estado;
  // Si localStorage falla (modo privado, cuota), la sesión sigue en memoria y
  // el día lo avisa una vez: perder datos en silencio sería peor que avisar.
  if (!r.guardado) fallaGuardado = true;
}

function irVista(v) {
  ocultarToast();
  vista = v;
  render();
  window.scrollTo(0, 0);
}

// ── Base de alimentos: fetch lazy, una vez ───────────────────────────────────

function cargarBase() {
  if (basePromesa) return basePromesa;
  baseError = false;
  basePromesa = fetch('data/alimentos.json')
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(lista => {
      base = Array.isArray(lista) ? lista : [];
      indice = construirIndice(base);
    })
    .catch(() => {
      // Promesa a null: "Reintentar" puede volver a disparar la carga.
      baseError = true;
      basePromesa = null;
    })
    .finally(() => {
      // Solo la zona de resultados: un render() completo reconstruiría el
      // campo de búsqueda y le robaría el foco justo al empezar a teclear.
      if (vista !== 'buscar') return;
      const zona = raiz?.querySelector('[data-zona="resultados"]');
      if (zona) zona.innerHTML = htmlResultados();
      anunciarResultados();
    });
  return basePromesa;
}

// ── Códigos de barras: data/codigos.json, lazy, al abrir la cámara ───────────

let codigos = null;         // { codigo: fila compacta } o null si no cargó
let codigosPromesa = null;

function cargarCodigos() {
  codigosPromesa ??= fetch('data/codigos.json')
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(d => { codigos = d && typeof d.productos === 'object' ? d.productos : {}; })
    .catch(() => { codigosPromesa = null; });
  return codigosPromesa;
}

async function codigoLeido(codigo) {
  const [escaner] = await Promise.all([import('./escaner.js'), cargarCodigos()]);
  const al = codigos && escaner.alimentoDeCodigo(codigo, codigos[codigo]);
  if (al) { abrirDetalleNuevo(al); return; }
  // Uno que ya registraste a mano: se repite tal cual, como un chip.
  const previa = ultimaEntradaPorId('COD-' + codigo);
  if (previa) {
    agregarEntradas(fecha, comidaDestino, [{ ...previa }],
      `${previa.nombre} en ${COMIDA_LBL[comidaDestino].toLowerCase()}`);
    return;
  }
  manual = manualVacio({ codigo, sinBase: !codigos });
  irVista('manual');
}

// ── Recientes y frecuentes ───────────────────────────────────────────────────

// La última entrada registrada con ese id, buscando del día más nuevo al más
// viejo: es la que presta nombre y cantidad al chip ("Avena · 60 g").
function ultimaEntradaPorId(id) {
  const fechas = Object.keys(estado.diario).sort().reverse();
  for (const f of fechas) {
    const dia = estado.diario[f];
    for (const c of COMIDAS) {
      const lista = dia[c] || [];
      for (let i = lista.length - 1; i >= 0; i--) {
        if (lista[i].id === id) return lista[i];
      }
    }
  }
  return null;
}

// Chips del buscador: recientes primero (el orden del almacén ya es "más
// reciente al frente") y después los frecuentes de los últimos 30 días que no
// estén ya en la fila. Tocar un chip registra con la última cantidad: es el
// camino de ≤3 toques (+ de la comida → chip) para lo que comes a diario.
function chipsSugeridos() {
  chipPorId = new Map();
  const vistos = new Set();
  const recientes = [];
  for (const id of estado.recientes.alimentos) {
    if (recientes.length >= 8) break;
    const e = ultimaEntradaPorId(id);
    if (!e) continue;
    recientes.push(e);
    vistos.add(id);
    chipPorId.set(id, e);
  }
  const cuenta = {};
  const fechas = Object.keys(estado.diario).sort().reverse().slice(0, 30);
  for (const f of fechas) {
    for (const c of COMIDAS) {
      for (const e of estado.diario[f][c] || []) cuenta[e.id] = (cuenta[e.id] || 0) + 1;
    }
  }
  const frecuentes = [];
  for (const id of Object.keys(cuenta).sort((a, b) => cuenta[b] - cuenta[a])) {
    if (frecuentes.length >= 4) break;
    if (vistos.has(id)) continue;
    const e = ultimaEntradaPorId(id);
    if (!e) continue;
    frecuentes.push(e);
    chipPorId.set(id, e);
  }
  return recientes.concat(frecuentes);
}

// ── Mutaciones del diario (todas pasan por el almacén y persisten) ───────────

function agregarEntradas(f, comida, entradas, textoToast, conCambiar = false) {
  // Cada entrada lleva un ts único: el deshacer quita EXACTAMENTE lo que se
  // añadió aquí (por ts + id), no "las N últimas de la franja": mover otra
  // entrada a esa comida, o un plato llegado desde Pedir, la ponía al final
  // y el deshacer viejo borraba la equivocada.
  const base = Date.now();
  const marcadas = entradas.map((e, i) => ({ ...e, ts: base + i }));
  for (const e of marcadas) estado = almacen.agregarAlDiario(estado, f, comida, e);
  persistir();
  irVista('dia');
  const claves = new Set(marcadas.map(e => e.ts + '|' + e.id));
  mostrarToast(textoToast, () => {
    const lista = estado.diario[f]?.[comida] || [];
    for (let i = lista.length - 1; i >= 0; i--) {
      if (claves.has(lista[i].ts + '|' + lista[i].id)) estado = almacen.quitarDelDiario(estado, f, comida, i);
    }
    persistir();
    if (vista === 'dia') render();
  }, conCambiar ? () => {
    // «Cambiar» abre en edición la entrada recién agregada (un chip repite la
    // última cantidad sin preguntar: aquí se corrige sin buscarla en el día).
    const i = (estado.diario[f]?.[comida] || []).findIndex(e => claves.has(e.ts + '|' + e.id));
    if (i >= 0) abrirDetalleEdicion(f, comida, i);
  } : null);
}

function agregarDesdeChip(id) {
  const e = chipPorId.get(id);
  if (!e) return;
  // Se repite tal cual (misma cantidad, mismos macros), con ts de ahora.
  agregarEntradas(fecha, comidaDestino, [{ ...e, ts: Date.now() }],
    `${e.nombre} en ${COMIDA_LBL[comidaDestino].toLowerCase()}`, true);
}

function repetirAyer(comida) {
  const ayer = estado.diario[sumarDias(fecha, -1)];
  const lista = ayer?.[comida] || [];
  if (!lista.length) return;
  agregarEntradas(fecha, comida, lista.map(e => ({ ...e, ts: Date.now() })),
    `${lista.length === 1 ? '1 alimento' : lista.length + ' alimentos'} de ayer en ${COMIDA_LBL[comida].toLowerCase()}`);
}

// ── Detalle: alta desde la base, o edición de una entrada existente ──────────

// La porción por defecto es la unidad NATURAL del alimento si la tiene: con
// porciones[0] el huevo arrancaba en "1 taza picada" (136 g ≈ 2,7 huevos).
// Las bebidas de la carta COSECHA solo declaran ml: su fila es por 100 ml y
// así se rotula (1 ml cuenta como 1 unidad de cantidad; la proporción es exacta).
function unidadDe(al) {
  return /^(BE\d|ADD-)/.test(al?.id_fuente || '') ? 'ml' : 'g';
}

function porcionDe(al) {
  const lista = Array.isArray(al.porciones) ? al.porciones.filter(p => p && Number.isFinite(p.g) && p.g > 0) : [];
  // Aceites, mantequilla, mayonesa, miel…: la medida natural es la cucharada
  // (con porciones[0] arrancaban en "1 taza": 1.500–2.000 kcal precargadas).
  const cuchara = /aceite|mantequilla|manteca|mayonesa|miel|crema|aderezo|salsa|azucar|mermelada|cajeta|jarabe|vinagreta|margarina/.test(normalizarTexto(al.nombre || ''))
    ? lista.find(x => /cucharad/i.test(x.nombre || '')) : null;
  const p = cuchara || lista.find(x => UNIDAD_NATURAL.test(x.nombre || '')) || lista[0] || null;
  return p && typeof p.nombre === 'string' && Number.isFinite(p.g) && p.g > 0
    ? { nombre: p.nombre, g: p.g }
    : null;
}

function abrirDetalleNuevo(al) {
  const porcion = porcionDe(al);
  det = {
    modo: 'nuevo',
    alimento: al,
    id: typeof al.id === 'string' && al.id !== '' ? al.id : al.nombre,
    nombre: al.nombre,
    comida: comidaDestino,
    porcion,
    // Con porción casera se parte de 1 porción; sin ella, de 100 g (la unidad
    // de la base). Nunca un campo vacío: un valor es editable, un hueco no.
    cantidad: porcion ? 1 : 100,
    editable: true,
    ref: null,
    entrada: null
  };
  irVista('detalle');
}

function abrirDetalleEdicion(f, comida, indice) {
  const e = estado.diario[f]?.[comida]?.[indice];
  if (!e) return;
  const enBase = base ? base.find(a => a.id === e.id) : null;
  let alimento = null, porcion = null, cantidad = 0, editable = false;
  if (enBase) {
    alimento = enBase;
    const match = e.porcion && Array.isArray(enBase.porciones)
      ? enBase.porciones.find(p => p.g === e.porcion.g && p.nombre === e.porcion.nombre)
      : null;
    porcion = match ? { nombre: match.nombre, g: match.g } : null;
    cantidad = porcion ? Math.round((e.gramos / porcion.g) * 100) / 100 : e.gramos;
    editable = true;
  } else if (e.gramos > 0) {
    // Sin alimento en la base (un plato COSECHA, o una base que cambió), la
    // propia entrada hace de alimento por 100 g: reescalar sigue siendo
    // posible y los macros guardan la misma proporción que traían.
    const f100 = 100 / e.gramos;
    alimento = {
      id: e.id, nombre: e.nombre,
      proteina_g: e.macros.prot * f100,
      carbohidratos_g: e.macros.carb * f100,
      grasa_g: e.macros.gras * f100,
      kcal: e.macros.kcalFuente * f100,
      porciones: e.porcion ? [e.porcion] : []
    };
    porcion = e.porcion ? { ...e.porcion } : null;
    cantidad = porcion ? Math.round((e.gramos / porcion.g) * 100) / 100 : e.gramos;
    editable = true;
  }
  // Con gramos en 0 no hay proporción que escalar: fue un registro a mano y
  // se corrige como se capturó, con su nombre y sus macros (o sus kcal).
  if (!editable) {
    manual = manualVacio({
      nombre: e.nombre, prot: String(e.macros.prot), carb: String(e.macros.carb), gras: String(e.macros.gras),
      kcal: String(Math.round(kcalDerivada(e.macros))), modo: e.estimado ? 'kcal' : 'macros'
    });
  }
  det = {
    modo: 'editar', alimento, porcion, cantidad, editable,
    id: e.id, nombre: e.nombre, comida,
    ref: { fecha: f, comida, indice }, entrada: e
  };
  irVista('detalle');
}

function confirmarDetalle() {
  if (det.modo === 'nuevo') {
    const { gramos, macros } = macrosDeCantidad(det.alimento, det.cantidad, det.porcion);
    if (gramos <= 0) { avisarCantidad(); return; }
    const entrada = {
      id: det.id, nombre: det.nombre, gramos,
      porcion: det.porcion, macros, origen: 'base', ts: Date.now()
    };
    agregarEntradas(fecha, det.comida, [entrada],
      `${entrada.nombre} en ${COMIDA_LBL[det.comida].toLowerCase()}`);
    return;
  }
  const ref = det.ref;
  let cambios;
  if (det.editable) {
    const { gramos, macros } = macrosDeCantidad(det.alimento, det.cantidad, det.porcion);
    if (gramos <= 0) { avisarCantidad(); return; }
    cambios = { gramos, porcion: det.porcion, macros };
  } else {
    cambios = leerManual();
    if (!cambios) return;
  }
  if (det.comida === ref.comida) {
    estado = almacen.editarEnDiario(estado, ref.fecha, ref.comida, ref.indice, cambios);
    persistir();
    irVista('dia');
    return;
  }
  // Cambió de franja: se quita de donde estaba y se agrega a la nueva, con
  // su ts original (fue comida cuando fue comida; mover no es re-registrar).
  const original = det.entrada;
  const destino = det.comida;
  const nueva = { ...original, ...cambios };
  estado = almacen.quitarDelDiario(estado, ref.fecha, ref.comida, ref.indice);
  estado = almacen.agregarAlDiario(estado, ref.fecha, destino, nueva);
  persistir();
  irVista('dia');
  // Deshacer la devuelve a su comida tal como estaba (al final de la franja).
  mostrarToast(`Movido a ${COMIDA_LBL[destino].toLowerCase()}`, () => {
    const i = (estado.diario[ref.fecha]?.[destino] || []).findIndex(e => e.ts === nueva.ts && e.id === nueva.id);
    if (i < 0) return;
    estado = almacen.quitarDelDiario(estado, ref.fecha, destino, i);
    estado = almacen.agregarAlDiario(estado, ref.fecha, ref.comida, original);
    persistir();
    if (vista === 'dia') render();
  });
}

// ── Registro a mano: lo que no está en la base también se puede anotar ────────
// `modo`: 'macros' (P/C/G de la etiqueta) o 'kcal' («Solo sé las calorías»).
const manualVacio = extra => ({ nombre: '', prot: '', carb: '', gras: '', kcal: '', modo: 'macros', ...extra });
let manual = manualVacio();
let verMasSeccion = null;   // sección de resultados desplegada entera

const numManual = v => (Number.isFinite(parseFloat(v)) && parseFloat(v) >= 0 ? parseFloat(v) : 0);
// La cifra viva bajo los campos: las kcal que saldrán (siempre 4P+4C+9G) y,
// con solo calorías, los macros que se van a anotar.
const macrosManual = () => (manual.modo === 'kcal'
  ? macrosDeKcal(numManual(manual.kcal))
  : { prot: numManual(manual.prot), carb: numManual(manual.carb), gras: numManual(manual.gras) });
const textoManualKcal = () => `${Math.round(kcalDerivada(macrosManual()))} kcal`;
const textoManualEst = () => `Se anota como estimado: ${txtMacros(macrosManual())} (20 % proteína, 50 % carbohidratos y 30 % grasa).`;

// Nombre + macros (o solo kcal) + cifra viva + error: los mismos campos al
// registrar a mano y al corregir después una entrada registrada así.
function htmlCamposManual() {
  const campo = (id, lbl, val, max = 500) => `<div class="fg"><label for="dia-m-${id}">${lbl}</label>
      <input type="number" inputmode="decimal" min="0" max="${max}" id="dia-m-${id}" data-rol="manual-campo" data-campo="${id}" value="${esc(val)}"></div>`;
  const kcal = manual.modo === 'kcal';
  return `<div class="fg dia-campo"><label for="dia-m-nombre">Alimento</label>
      <input type="text" id="dia-m-nombre" data-rol="manual-campo" data-campo="nombre" maxlength="60" value="${esc(manual.nombre)}"></div>
    <div class="sub-toggle" role="group" aria-label="Qué datos tienes">
      <button type="button" class="st-btn${kcal ? '' : ' st-active'}" data-accion="manual-modo" data-modo="macros" aria-pressed="${!kcal}">Tengo los macros</button>
      <button type="button" class="st-btn${kcal ? ' st-active' : ''}" data-accion="manual-modo" data-modo="kcal" aria-pressed="${kcal}">Solo sé las calorías</button>
    </div>
    ${kcal
      ? `<div class="dia-campo">${campo('kcal', 'Calorías — kcal', manual.kcal, 5000)}</div>
         <p class="dia-vacio-s" data-zona="manual-est">${textoManualEst()}</p>`
      : `<div class="form-grid">
          ${campo('prot', 'Proteína — g', manual.prot)}
          ${campo('carb', 'Carbohidratos — g', manual.carb)}
          ${campo('gras', 'Grasas — g', manual.gras)}
        </div>`}
    <p class="dia-manual-kcal" data-zona="manual-kcal" aria-live="polite">${textoManualKcal()}</p>
    <p class="form-error" data-zona="manual-error" role="alert"></p>`;
}

function htmlManual() {
  return `<div class="dia-sub-hd">
      <button type="button" class="dia-volver" data-accion="manual-volver">${CHEV}<span>Buscar</span></button>
    </div>
    <h2 class="stitle dia-sub-titulo">Registrar a mano</h2>
    ${manual.codigo ? `<p class="dia-vacio-s dia-codigo-aviso">${manual.sinBase
      ? 'No se pudo cargar la base de códigos.'
      : `El código ${esc(manual.codigo)} no está en la base.`} Regístralo una vez con los datos de su etiqueta y la próxima vez que lo escanees se agrega solo.</p>` : ''}
    <p class="dia-vacio-s">Escribe lo que comiste y sus macros (de la etiqueta o tu app de confianza). Si solo sabes las calorías, también sirve.</p>
    ${htmlCamposManual()}
    <button type="button" class="btn btn-main dia-cta" data-accion="manual-confirmar">Agregar a ${COMIDA_LBL[comidaDestino].toLowerCase()}</button>`;
}

// Valida los campos de htmlCamposManual(). Con error lo pinta EN el formulario
// (campo, rango y foco) y devuelve null; si no, lo que va a la entrada.
function leerManual() {
  const nombre = manual.nombre.trim();
  const n = v => parseFloat(v);
  const soloKcal = manual.modo === 'kcal';
  const vals = soloKcal ? { kcal: n(manual.kcal) } : { prot: n(manual.prot), carb: n(manual.carb), gras: n(manual.gras) };
  const tope = soloKcal ? 5000 : 500;
  const err = raiz.querySelector('[data-zona="manual-error"]');
  const malos = Object.entries(vals).filter(([, v]) => !(Number.isFinite(v) && v >= 0 && v <= tope));
  raiz.querySelectorAll('[data-rol="manual-campo"]').forEach(i => i.removeAttribute('aria-invalid'));
  const ETQ = { prot: 'Proteína', carb: 'Carbohidratos', gras: 'Grasas', kcal: 'Calorías' };
  const primero = soloKcal ? 'kcal' : 'prot';
  let campoMalo = null, msg = '';
  if (!nombre) { campoMalo = 'nombre'; msg = 'Escribe qué comiste.'; }
  else if (malos.length) { campoMalo = malos[0][0]; msg = `${malos.map(([k]) => ETQ[k]).join(', ')}: escribe un número de 0 a ${tope}${soloKcal ? '' : ' g'}.`; }
  else if (Object.values(vals).reduce((a, v) => a + v, 0) <= 0) { campoMalo = primero; msg = soloKcal ? 'Escribe cuántas calorías fueron.' : 'Al menos un macro tiene que ser mayor que 0.'; }
  if (campoMalo) {
    if (err) { err.textContent = msg; err.id = 'dia-m-error'; }
    (campoMalo === 'nombre' ? [['nombre']] : (malos.length ? malos : [[primero]])).forEach(([k]) => {
      const i = raiz.querySelector(`#dia-m-${k}`);
      if (i) { i.setAttribute('aria-invalid', 'true'); i.setAttribute('aria-describedby', 'dia-m-error'); }
    });
    raiz.querySelector(`#dia-m-${campoMalo}`)?.focus();
    return null;
  }
  const macros = soloKcal ? macrosDeKcal(vals.kcal) : vals;
  return {
    nombre, gramos: 0, porcion: null, estimado: soloKcal,
    macros: { ...macros, kcalFuente: soloKcal ? vals.kcal : kcalDerivada(macros) }
  };
}

function confirmarManual() {
  const m = leerManual();
  if (!m) return;
  const entrada = {
    // Con código escaneado, el id es el código: el siguiente escaneo lo encuentra.
    id: manual.codigo ? 'COD-' + manual.codigo : 'MANUAL-' + normalizarTexto(m.nombre).replace(/\s+/g, '-'),
    ...m, origen: 'base', ts: Date.now()
  };
  manual = manualVacio();
  agregarEntradas(fecha, comidaDestino, [entrada], `${m.nombre} en ${COMIDA_LBL[comidaDestino].toLowerCase()}`);
}

// Cantidad vacía o 0: no hay nada que guardar, pero el toque no puede morir en
// silencio. Un solo mensaje (no uno por toque), ligado al campo.
function avisarCantidad() {
  const campo = raiz.querySelector('#dia-cantidad');
  if (campo) { campo.setAttribute('aria-invalid', 'true'); campo.setAttribute('aria-describedby', 'dia-cant-error'); campo.focus(); }
  const vivo = raiz.querySelector('[data-zona="detalle-macros"]');
  if (vivo && !raiz.querySelector('#dia-cant-error')) {
    vivo.insertAdjacentHTML('afterbegin', '<p class="form-error" id="dia-cant-error" role="alert">Escribe una cantidad mayor que 0.</p>');
  }
}

function quitarDesdeDetalle() {
  const { fecha: f, comida: c, indice } = det.ref;
  const e = estado.diario[f]?.[c]?.[indice];
  estado = almacen.quitarDelDiario(estado, f, c, indice);
  persistir();
  irVista('dia');
  if (e) {
    // Deshacer re-agrega al FINAL de la franja: se pierde la posición exacta,
    // pero recuperar el dato importa más que el orden dentro de la comida.
    mostrarToast(`Quitaste ${e.nombre}`, () => {
      estado = almacen.agregarAlDiario(estado, f, c, e);
      persistir();
      if (vista === 'dia') render();
    });
  }
}

// ── Toast de deshacer ────────────────────────────────────────────────────────

function mostrarToast(texto, fn, cambiar = null) {
  const zona = raiz.querySelector('[data-zona="toast"]');
  if (!zona) return;
  clearTimeout(toastTimer);
  deshacerFn = fn || null;
  cambiarFn = cambiar;
  zona.innerHTML = `<div class="dia-toast" role="status">
    <span class="dia-toast-txt">${esc(texto)}</span>
    ${cambiar ? '<button type="button" class="dia-toast-btn" data-accion="toast-cambiar">Cambiar</button>' : ''}
    ${fn ? '<button type="button" class="dia-toast-btn" data-accion="deshacer">Deshacer</button>' : ''}
  </div>`;
  // Doble rAF: la clase de entrada tiene que llegar un frame después de que
  // el nodo exista, o la transición (solo transform/opacity) no corre. Con
  // prefers-reduced-motion el barrido global de styles.css la deja en .01ms.
  const t = zona.firstElementChild;
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('dia-toast-on')));
  toastTimer = setTimeout(ocultarToast, TOAST_MS);
  // WCAG 2.2.1: con el foco o el puntero encima el tiempo se pausa; al salir
  // vuelve a correr entero. Con teclado ya se alcanza "Deshacer" a tiempo.
  const pausar = () => clearTimeout(toastTimer);
  const seguir = () => { clearTimeout(toastTimer); toastTimer = setTimeout(ocultarToast, TOAST_MS); };
  t.addEventListener('focusin', pausar);
  t.addEventListener('mouseenter', pausar);
  t.addEventListener('focusout', seguir);
  t.addEventListener('mouseleave', seguir);
}

function ocultarToast() {
  clearTimeout(toastTimer);
  toastTimer = null;
  deshacerFn = null;
  cambiarFn = null;
  const zona = raiz?.querySelector('[data-zona="toast"]');
  if (zona) zona.innerHTML = '';
}

// ── Exportar / importar ──────────────────────────────────────────────────────

function exportarRespaldo() {
  const blob = new Blob([almacen.exportarJSON(estado)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `cosecha-respaldo-${almacen.hoyISO()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // El revoke va diferido: revocar en el mismo tick corta la descarga en Safari.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function recibirArchivo(archivo) {
  archivo.text().then(texto => {
    importOk = false;
    try {
      // importarJSON migra y valida; si el archivo no sirve, lanza con un
      // mensaje en es-MX que se pinta tal cual bajo los botones.
      importPendiente = almacen.importarJSON(texto);
      importError = '';
    } catch (e) {
      importPendiente = null;
      importError = e.message;
    }
    datosAbierto = true;
    render();
  });
}

function confirmarImportacion() {
  // Un respaldo sin perfil ni meta no borra los del dispositivo: se conservan
  // (antes se perdían sin aviso, incluidos los macros de la nutrióloga).
  const actual = almacen.cargar();
  if (!importPendiente.perfil && actual.perfil) importPendiente = { ...importPendiente, perfil: actual.perfil };
  if (!importPendiente.metaCache && actual.metaCache) importPendiente = { ...importPendiente, metaCache: actual.metaCache };
  estado = importPendiente;
  importPendiente = null;
  importOk = true;
  // Importar es la ÚNICA operación de reemplazo TOTAL: el respaldo se escribe
  // entero, sin pasar por el injerto de persistir() (que solo lleva las ramas
  // del diario y descartaba entrenamientos, rutinas y meta en silencio).
  const r = almacen.actualizar(() => estado);
  estado = r.estado;
  if (!r.guardado) fallaGuardado = true;
  window.dispatchEvent(new CustomEvent('cosecha:importado'));
  fecha = almacen.hoyISO();
  datosAbierto = true;
  render();
}

// ── HTML de cada vista ───────────────────────────────────────────────────────

function etiquetaFecha(f) {
  const hoy = almacen.hoyISO();
  const [a, m, d] = f.split('-').map(Number);
  const txt = new Date(a, m - 1, d).toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric', month: 'short' });
  if (f === hoy) return 'Hoy · ' + txt;
  if (f === sumarDias(hoy, -1)) return 'Ayer · ' + txt;
  return txt.charAt(0).toUpperCase() + txt.slice(1);
}

// «Agregar a cena · ayer jue 3»: registrando en otro día, el título lo dice.
function sufijoDia() {
  const hoy = almacen.hoyISO();
  if (fecha === hoy) return '';
  const [a, m, d] = fecha.split('-').map(Number);
  const ayer = fecha === sumarDias(hoy, -1);
  const txt = new Date(a, m - 1, d).toLocaleDateString('es-MX', ayer ? { weekday: 'short', day: 'numeric' } : { weekday: 'short', day: 'numeric', month: 'short' });
  return ` · ${ayer ? 'ayer ' : ''}${txt.replace(',', '')}`;
}

// Una barra de macro: rótulo, lo que llevas de tu meta y, a la derecha, lo que
// falta o sobra. El riel y el relleno son los del tracker de Pedir (.bar-bg /
// .bar-fill con transform:scaleX, nunca width) y los tres canales
// --green/--blue/--amber; al pasarse la barra solo se queda llena.
function htmlBarra(lbl, clase, valor, meta, unidad = 'g', promedio = false) {
  const frac = meta > 0 ? Math.min(1, valor / meta) : 0;
  return `<div class="dia-mac">
    <div class="dia-mac-top"><span class="gt-bar-lbl">${lbl}</span><span class="dia-mac-ratio">${Math.round(valor)} / ${Math.round(meta)} ${unidad}</span><span class="dia-mac-est">${estadoMacro(valor, meta, unidad, promedio)}</span></div>
    <div class="bar-bg"><div class="bar-fill ${clase}" style="transform:scaleX(${frac})"></div></div>
  </div>`;
}

// «Tu día» responde primero a "¿cuánto me queda?": la cifra grande es lo que
// queda por comer (o lo que va de más, con «+»); lo consumido contra la meta
// queda arriba a la derecha, en pequeño. Es el mismo número que el anillo de Hoy.
function htmlProgreso(md, sumas) {
  const kcal = Math.round(sumas.kcal);
  const metaKcal = Math.round(md.kcal);
  const restante = metaKcal - kcal;
  const esHoy = fecha === almacen.hoyISO();
  const cifra = restante >= 0 ? restante : `+${-restante}`;
  const rotulo = restante < 0 ? 'kcal sobre tu meta' : esHoy ? 'kcal por comer' : 'kcal quedaron por comer';
  return `<section class="gap-wrap dia-progreso" aria-label="Progreso del día">
    <div class="dia-pg-top">
      <div class="dia-pg-hd"><span class="dia-pg-lbl">Tu día</span><span class="dia-pg-sub">${kcal} de ${metaKcal} kcal</span></div>
      <p class="dia-pg-n"><span class="dia-pg-num">${cifra}</span> <span class="dia-pg-u">${rotulo}</span></p>
    </div>
    <div class="dia-barras">
      ${htmlBarra('Proteína', 'bp', sumas.prot, md.prot)}
      ${htmlBarra('Carbos', 'bc', sumas.carb, md.carb)}
      ${htmlBarra('Grasas', 'bg2', sumas.gras, md.gras)}
    </div>
  </section>`;
}

// La meta llegó por comida y nadie dijo cuántas comidas al día: se pregunta
// UNA vez (guardarPerfil la deja en perfil.comidasDiario) y no se vuelve a ver.
function htmlPreguntaComidas() {
  return `<section class="gap-wrap dia-pregunta" aria-label="Comidas por día">
    <div class="gap-hd"><span>Tu meta</span></div>
    <div class="dia-pregunta-body">
      <p>Tu meta está definida por comida. ¿Cuántas comidas registras al día? Lo preguntamos una sola vez.</p>
      <div class="dia-pills">
        ${[2, 3, 4, 5].map(n => `<button type="button" class="dia-pill" data-accion="comidas-dia" data-n="${n}">${n}</button>`).join('')}
      </div>
    </div>
  </section>`;
}

function htmlEntrada(e, comida, i) {
  const kcal = Math.round(kcalDerivada(e.macros));
  const cant = e.porcion
    ? `${fmt1(e.gramos / e.porcion.g)} × ${esc(e.porcion.nombre)}`
    : e.gramos > 0 ? `${fmt1(e.gramos)} g` : `registrado a mano${e.estimado ? ' (estimado)' : ''}`;
  return `<li><button type="button" class="dia-entrada" data-accion="editar-entrada" data-comida="${comida}" data-indice="${i}">
    <span class="dia-e-main">
      <span class="dia-e-nm">${esc(e.nombre)}</span>
      <span class="dia-e-sub">${cant}</span>
      <span class="dia-e-sub">${txtMacros(e.macros, Math.round)}</span>
    </span>
    <span class="dia-e-kcal">${kcal} kcal</span>
  </button></li>`;
}

const REPETIR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>';

// «Repetir lo de ayer» dice QUÉ se va a repetir y cuánto suma, no solo
// cuántos alimentos: se decide de un vistazo, sin ir a ver el día anterior.
// '' si el día anterior no tuvo nada en esa comida.
function htmlRepetir(c, suelto = false) {
  const fAyer = sumarDias(fecha, -1);
  const deAyer = estado.diario[fAyer]?.[c] || [];
  if (!deAyer.length) return '';
  return `<button type="button" class="dia-repetir${suelto ? ' dia-repetir-suelto' : ''}" data-accion="repetir-ayer" data-comida="${c}">
      <span class="dia-repetir-ico">${REPETIR}</span>
      <span class="dia-e-main">
        <span class="dia-e-nm">${fecha === almacen.hoyISO() ? 'Repetir lo de ayer' : 'Repetir lo del día anterior'}</span>
        <span class="dia-e-sub dia-repetir-que">${esc(deAyer.map(e => e.nombre).join(', '))}</span>
      </span>
      <span class="dia-e-kcal">${Math.round(sumarDia(estado.diario[fAyer]).comidas[c].kcal)} kcal</span>
    </button>`;
}

function htmlComidas(sumas) {
  const dia = estado.diario[fecha] || {};
  return COMIDAS.map(c => {
    const lista = dia[c] || [];
    const sub = sumas.comidas[c];
    // Sin entradas el subtotal se queda vacío: un "—" junto al botón de +
    // se leía como un botón de menos (visto en el humo con Chrome).
    const kcal = lista.length ? `${Math.round(sub.kcal)} kcal` : '';
    // «+ Agregar» SIEMPRE con su palabra: el «+» suelto de las comidas con
    // alimentos no se reconocía como el mismo botón.
    const mas = `<button type="button" class="dia-mas dia-vacia-btn" data-accion="abrir-buscar" data-comida="${c}" aria-label="Agregar a ${COMIDA_LBL[c].toLowerCase()}">${MAS}<span>Agregar</span></button>`;
    // Una comida vacía ocupa UNA fila (o dos, con «Repetir lo de ayer»): el
    // día en blanco cabe en una pantalla.
    const cuerpo = lista.length
      ? `<ul class="dia-lista">${lista.map((e, i) => htmlEntrada(e, c, i)).join('')}</ul>`
      : htmlRepetir(c);
    return `<section class="dia-comida${cuerpo ? '' : ' dia-comida-sola'}" aria-label="${COMIDA_LBL[c]}">
      <header class="dia-comida-hd">
        <svg class="dia-comida-ico dia-ico-${c}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${COMIDA_ICO[c]}</svg>
        <span class="dia-comida-nm">${COMIDA_LBL[c]}</span>
        <span class="dia-comida-kcal">${kcal}</span>
        ${mas}
      </header>
      ${cuerpo}
    </section>`;
  }).join('');
}

function htmlDatos() {
  const confirmar = importPendiente ? `<div class="dia-import-confirmar" role="alert">
      <p>Esto sustituye tu diario y tus entrenamientos por los del respaldo${importPendiente.perfil ? ', y también tu perfil y tu meta' : '. Tu perfil y tu meta se conservan (el respaldo no los trae)'}.</p>
      <div class="dia-datos-botones">
        <button type="button" class="btn btn-main" data-accion="importar-confirmar">Sí, importar</button>
        <button type="button" class="btn btn-ghost" data-accion="importar-cancelar">Cancelar</button>
      </div>
    </div>` : '';
  return `<details class="dia-datos"${datosAbierto ? ' open' : ''}>
    <summary class="dia-datos-sum" data-accion="datos-toggle">
      <span>Tus datos</span>
      <span class="dia-datos-chev" aria-hidden="true">${CHEV}</span>
    </summary>
    <div class="dia-datos-body">
      <p>Guarda una copia de tus datos o restaura una.</p>
      <p class="dia-fuentes">Datos nutricionales: USDA FoodData Central (dominio público, CC0 1.0) y carta COSECHA. Los desvíos de etiqueta van marcados, no corregidos.</p>
      <div class="dia-datos-botones">
        <button type="button" class="btn btn-ghost" data-accion="exportar">Exportar respaldo</button>
        <button type="button" class="btn btn-ghost" data-accion="importar-elegir">Importar respaldo</button>
      </div>
      <input type="file" accept="application/json,.json" data-rol="importar-file" hidden aria-hidden="true">
      ${importError ? `<p class="form-error" role="alert">${esc(importError)}</p>` : ''}
      ${confirmar}
      ${importOk ? '<p class="dia-datos-ok">Respaldo importado.</p>' : ''}
    </div>
  </details>`;
}

// Sin meta no hay contra qué medir el día: el diario espera al perfil en vez
// de inventarse una meta propia (regla del proyecto: una sola fuente de meta).
function htmlVacio() {
  return `<div class="dia-vacio">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 5a2 2 0 0 1 2-2h12v18H7a2 2 0 0 1-2-2z"/><path d="M9 3v18"/></svg>
    <p class="dia-vacio-t">Tu diario usa la misma meta que tu plato</p>
    <p class="dia-vacio-s">Crea tu perfil una sola vez y aquí verás tu progreso de proteína, carbohidratos y grasas de cada día.</p>
    <button type="button" class="btn btn-main" data-accion="ir-pedir">Completa tu perfil en Pedir</button>
  </div>
  ${htmlDatos()}`;
}

function htmlDia() {
  const meta = getMeta ? getMeta() : null;
  if (!meta) return htmlVacio();
  const md = metaDelDia(meta, estado.perfil);
  const sumas = sumarDia(estado.diario[fecha]);
  const hoy = almacen.hoyISO();
  const esHoy = fecha === hoy;
  const aviso = fallaGuardado
    ? '<p class="form-error" role="alert">No pude guardar en este dispositivo: tus cambios podrían perderse al cerrar. Revisa el espacio o el modo privado.</p>'
    : '';
  return `<nav class="dia-fechas" aria-label="Cambiar de día">
      <button type="button" class="dia-fecha-btn" data-accion="fecha-prev" aria-label="Día anterior">${CHEV}</button>
      <div class="dia-fecha-centro">
        <button type="button" class="dia-fecha-lbl dia-fecha-cal" data-accion="ver-calendario" aria-label="${etiquetaFecha(fecha)}. Ver el calendario del mes">${ICO_CAL}<span>${etiquetaFecha(fecha)}</span></button>
        ${esHoy ? '' : '<button type="button" class="dia-hoy-btn" data-accion="fecha-hoy">Hoy</button>'}
      </div>
      <button type="button" class="dia-fecha-btn dia-fecha-sig" data-accion="fecha-next" aria-label="Día siguiente" ${esHoy ? 'disabled' : ''}>${CHEV}</button>
    </nav>
    ${aviso}
    ${md && md.pendiente ? htmlPreguntaComidas() : ''}
    ${md && !md.pendiente ? htmlProgreso(md, sumas) : ''}
    ${htmlComidas(sumas)}
    <button type="button" class="btn btn-ghost dia-semana-btn" data-accion="ver-semana">Ver mi semana</button>
    ${htmlDatos()}`;
}

// ── Buscador ─────────────────────────────────────────────────────────────────

function htmlChips() {
  const chips = chipsSugeridos();
  if (!chips.length) return '';
  return `<div class="dia-chips-zona">
    <div class="sec-lbl">Recientes y frecuentes</div>
    <div class="dia-chips">${chips.map(e => {
      const cant = e.porcion ? `${fmt1(e.gramos / e.porcion.g)} × ${esc(e.porcion.nombre)}` : e.gramos > 0 ? `${fmt1(e.gramos)} g` : 'a mano';
      return `<button type="button" class="dia-chip" data-accion="chip" data-id="${esc(e.id)}">
        <span class="dia-chip-nm">${esc(e.nombre)}</span>
        <span class="dia-chip-sub">${cant} · ${Math.round(kcalDerivada(e.macros))} kcal</span>
      </button>`;
    }).join('')}</div>
  </div>`;
}

// Los resultados cambian sin mover el foco: sin un mensaje de estado, quien
// usa lector de pantalla no se entera de que hay (o no hay) coincidencias
// (WCAG 4.1.3). Se anuncia el CONTEO, con pausa, no la lista entera.
let anuncioT = null;
function anunciarResultados() {
  clearTimeout(anuncioT);
  anuncioT = setTimeout(() => {
    const el = raiz?.querySelector('[data-zona="anuncio"]');
    const zona = raiz?.querySelector('[data-zona="resultados"]');
    if (!el || !zona) return;
    if (normalizarTexto(consulta) === '') { el.textContent = ''; return; }
    const n = zona.querySelectorAll('[data-accion="resultado"]').length;
    if (zona.querySelector('[data-accion="codigo-escrito"]')) el.textContent = 'Parece un código de barras';
    else if (zona.querySelector('.dia-parcial')) el.textContent = `Sin coincidencia exacta. ${n} parecidos`;
    else el.textContent = n ? `${n} ${n === 1 ? 'resultado' : 'resultados'}` : 'Sin resultados';
  }, 450);
}

function htmlResultados() {
  // Solo dígitos (8–14) es un código de barras escrito a mano: misma ruta que
  // el escáner. Con botón y no al teclear: a media escritura aún no es el código.
  const cod = consulta.trim();
  if (/^\d{8,14}$/.test(cod)) {
    return `<div class="dia-estado">
      <p class="dia-vacio-s">Eso parece un código de barras.</p>
      <button type="button" class="btn btn-main" data-accion="codigo-escrito" data-codigo="${cod}">Buscar el código ${cod}</button>
    </div>`;
  }
  if (baseError) {
    return `<div class="dia-estado">
      <p class="dia-vacio-t">Base de alimentos no disponible</p>
      <p class="dia-vacio-s">No pude cargar la lista de alimentos. Tus recientes siguen funcionando.</p>
      <button type="button" class="btn btn-ghost" data-accion="reintentar-base">Reintentar</button>
    </div>`;
  }
  if (base === null) return '<p class="dia-estado dia-vacio-s">Cargando la base de alimentos…</p>';
  if (normalizarTexto(consulta) === '') return '';
  let g = buscarAgrupado(indice, consulta);
  // `q`: lo que de verdad se buscó (la consulta, o lo que quedó de ella).
  let q = consulta.trim();
  let parcial = '';
  if (!g.alimentos.length && !g.platillos.length && !g.cosecha.length) {
    const manualBtn = `<button type="button" class="btn btn-ghost" data-accion="manual">Registrar «${esc(q)}» a mano</button>`;
    const par = buscarParcial(indice, consulta);
    if (!par) {
      return `<div class="dia-estado">
        <p class="dia-vacio-s">Nada con «${esc(q)}». Prueba con otro nombre o regístralo tú.</p>
        ${manualBtn}
      </div>`;
    }
    parcial = `<div class="dia-estado dia-parcial">
      <p class="dia-vacio-s">No encontramos «${esc(q)}».</p>
      ${manualBtn}
      <p class="dia-vacio-s">Quizá buscabas:</p>
    </div>`;
    g = par.grupos;
    q = par.consulta;
  }
  // Cada fila enseña la kcal de la PORCIÓN con la que se va a registrar (1
  // pieza, 1 cucharada), como hacen MyFitnessPal o Yazio: «884 kcal» de aceite
  // por 100 g asusta y no es lo que nadie se sirve. Es la misma porción y
  // cantidad con la que abre el detalle, así el número no cambia al entrar.
  // Sin porción casera, por 100 g.
  const fila = a => {
    const p = porcionDe(a);
    const { gramos, macros } = p ? macrosDeCantidad(a, 1, p) : macrosDeCantidad(a, 100);
    const kcal = Math.round(kcalDerivada(macros));
    const medida = p ? `${esc(p.nombre)} · ${fmt1(gramos)} ${unidadDe(a)}` : `por 100 ${unidadDe(a)}`;
    return `<li><button type="button" class="dia-entrada" data-accion="resultado" data-id="${esc(a.id)}">
      <span class="dia-e-main">
        <span class="dia-e-nm">${esc(a.nombre)}</span>
        <span class="dia-e-sub">${medida}</span>
        <span class="dia-e-sub">${txtMacros(macros)}</span>
      </span>
      <span class="dia-e-kcal">${kcal} kcal</span>
    </button></li>`;
  };
  const seccion = (titulo, lista, max, clave) => {
    if (!lista.length) return '';
    const abierta = verMasSeccion === clave;
    const visibles = abierta ? lista : lista.slice(0, max);
    return `<section class="dia-res-sec" aria-label="${titulo}">
      <h3 class="dia-res-t">${titulo}</h3>
      <ul class="dia-lista dia-resultados">${visibles.map(fila).join('')}</ul>
      ${lista.length > max && !abierta ? `<button type="button" class="dia-ver-mas" data-accion="ver-mas" data-seccion="${clave}">Ver ${lista.length - max} más</button>` : ''}
    </section>`;
  };
  // Se busca un ALIMENTO: se enseña el alimento solo. Los platillos que lo
  // llevan (tacos, guisados) y el menú COSECHA quedan detrás de un enlace,
  // salvo que la búsqueda nombre un platillo ("taco", "mole") o que no haya
  // ningún alimento con ese nombre.
  const verOtros = pidePlatillo(q) || !g.alimentos.length || verMasSeccion === 'otros';
  const nOtros = g.platillos.length + g.cosecha.length;
  const aMano = parcial ? '' : '<button type="button" class="dia-manual-link" data-accion="manual">¿No está? Regístralo a mano</button>';
  if (verOtros) {
    // Si se pidió un platillo, los platillos van PRIMERO; de los alimentos
    // solo los que llevan la palabra en el nombre (no coincidencias sueltas
    // por sinónimo, como "lengua" al buscar "taco").
    if (pidePlatillo(q)) {
      const qn = normalizarTexto(q).split(' ');
      const porNombre = g.alimentos.filter(a => qn.every(w => incluyePalabra(normalizarTexto(a.nombre), w)));
      // Si el filtro dejaría la lista vacía («milanesa» solo existe como
      // sinónimo), se enseñan los aciertos por sinónimo: mejor que nada.
      const conNombre = g.platillos.length || g.cosecha.length || porNombre.length ? porNombre : g.alimentos;
      return `${parcial}${seccion('Platillos', g.platillos, 10, 'platillos')}
      ${seccion('Del menú COSECHA', g.cosecha, 4, 'cosecha')}
      ${seccion('Alimentos', conNombre, 6, 'alimentos')}
      ${aMano}`;
    }
    return `${parcial}${seccion('Alimentos', g.alimentos, 10, 'alimentos')}
    ${seccion('Platillos', g.platillos, 6, 'platillos')}
    ${seccion('Del menú COSECHA', g.cosecha, 4, 'cosecha')}
    ${aMano}`;
  }
  return `${parcial}<ul class="dia-lista dia-resultados dia-solo">${(verMasSeccion === 'alimentos' ? g.alimentos : g.alimentos.slice(0, 12)).map(fila).join('')}</ul>
    ${g.alimentos.length > 12 && verMasSeccion !== 'alimentos' ? `<button type="button" class="dia-ver-mas" data-accion="ver-mas" data-seccion="alimentos">Ver ${g.alimentos.length - 12} más</button>` : ''}
    ${nOtros ? `<button type="button" class="dia-manual-link" data-accion="ver-mas" data-seccion="otros">Ver platillos con «${esc(q)}» (${nOtros})</button>` : ''}
    ${aMano}`;
}

function htmlBuscar() {
  return `<div class="dia-sub-hd">
      <button type="button" class="dia-volver" data-accion="volver-dia">${CHEV}<span>Diario</span></button>
    </div>
    <h2 class="stitle dia-sub-titulo">Agregar a ${COMIDA_LBL[comidaDestino].toLowerCase()}${esc(sufijoDia())}</h2>
    <div class="dia-buscar-campo">
      <label class="dia-lbl" for="dia-buscar-input">Alimento</label>
      <div class="dia-buscar-caja">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M15.8 15.8L20.5 20.5"/></svg>
        <input type="search" id="dia-buscar-input" data-rol="buscar-input" value="${esc(consulta)}"
          placeholder="Busca un alimento o escanéalo" autocomplete="off">
      </div>
      <div class="dia-desliza">
        <span class="dia-desliza-txt">Desliza para escanear</span>
        <button type="button" class="dia-desliza-perilla" aria-label="Escanear código de barras: desliza a la derecha, o pulsa Enter"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M8 8v8M11 8v8M14 8v8M17 8v8"/></svg></button>
      </div>
    </div>
    <div data-zona="sugeridos"${normalizarTexto(consulta) === '' ? '' : ' hidden'}>${htmlRepetir(comidaDestino, true)}${htmlChips()}</div>
    <div data-zona="resultados">${htmlResultados()}</div>
    <p class="dia-sr" role="status" aria-live="polite" data-zona="anuncio"></p>`;
}

// ── Detalle ──────────────────────────────────────────────────────────────────

function htmlVivo() {
  const { gramos, macros } = macrosDeCantidad(det.alimento, det.cantidad, det.porcion);
  const kcal = Math.round(kcalDerivada(macros));
  const etiqueta = Math.round(macros.kcalFuente);
  // La etiqueta solo asoma cuando contradice de verdad a los macros (>15 %):
  // los ±9 kcal de redondeo conocidos de la base no son noticia.
  const difiere = kcal > 0 && Math.abs(etiqueta - kcal) / kcal > 0.15;
  const aviso = avisoPorcion(kcal, gramos);
  return `<div class="dia-vivo-kcal">${kcal} kcal</div>
    <div class="dia-vivo-macros">${txtMacros(macros)}</div>
    ${det.porcion ? `<div class="dia-vivo-g">${fmt1(gramos)} g en total</div>` : ''}
    ${difiere ? `<div class="dia-vivo-etq">La etiqueta dice ${etiqueta} kcal: difiere de sus propios macros.</div>` : ''}
    ${aviso ? `<p class="dia-vivo-etq dia-vivo-aviso" role="status">${aviso}</p>` : ''}`;
}

const MENOS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>';
const pasoCantidad = () => pasoDe(det.porcion);

function htmlDetalle() {
  const porciones = det.editable && det.alimento && Array.isArray(det.alimento.porciones)
    ? det.alimento.porciones.filter(p => p && Number.isFinite(p.g) && p.g > 0)
    : [];
  const pills = det.editable ? `<div class="dia-pills" role="group" aria-labelledby="dia-medida-lbl">
      <button type="button" class="dia-pill${det.porcion ? '' : ' dia-pill-on'}" data-accion="porcion" data-idx="-1" aria-pressed="${!det.porcion}">Gramos</button>
      ${porciones.map((p, i) => `<button type="button" class="dia-pill${det.porcion && det.porcion.nombre === p.nombre && det.porcion.g === p.g ? ' dia-pill-on' : ''}" data-accion="porcion" data-idx="${i}" aria-pressed="${!!(det.porcion && det.porcion.g === p.g && det.porcion.nombre === p.nombre)}">${esc(p.nombre)}</button>`).join('')}
    </div>` : '';
  // Primero la medida (pieza, taza, gramos) y debajo cuántas: se lee en el
  // orden en que se piensa y el − / + queda pegado a las calorías que cambia.
  // La cantidad se mueve con − / + (media porción, o 10 g) sin abrir el
  // teclado; el número del centro sigue siendo un campo para escribir otro
  // valor. Al lado va el nombre real de la medida, no «porciones».
  const unidad = det.editable ? (det.porcion ? `× ${esc(det.porcion.nombre)}` : unidadDe(det.alimento) === 'ml' ? 'mililitros' : 'gramos') : '';
  // Sin porciones caseras solo existe «Gramos»: no hay nada que elegir y la
  // medida ya va escrita junto al número.
  const medida = porciones.length ? `<div class="dia-campo">
      <div class="dia-lbl dia-lbl-txt" id="dia-medida-lbl">Medida</div>
      ${pills}
    </div>` : '';
  const campo = det.editable ? `${medida}
    <div class="dia-campo">
      <label class="dia-lbl" for="dia-cantidad">Cantidad</label>
      <div class="dia-cant-fila">
        <button type="button" class="dia-paso" data-accion="cant-menos" aria-label="Disminuir cantidad"${det.cantidad > pasoCantidad() ? '' : ' disabled'}>${MENOS}</button>
        <input type="number" id="dia-cantidad" data-rol="detalle-cantidad" inputmode="decimal"
          min="0" step="${det.porcion ? '0.5' : '1'}" value="${det.cantidad}">
        <button type="button" class="dia-paso" data-accion="cant-mas" aria-label="Aumentar cantidad">${MAS}</button>
        <span class="dia-cant-unidad">${unidad}</span>
      </div>
    </div>` : `<div class="dia-campo">${htmlCamposManual()}</div>`;
  const cta = det.modo === 'nuevo' ? `Agregar a ${COMIDA_LBL[det.comida].toLowerCase()}` : 'Guardar cambios';
  return `<div class="dia-sub-hd">
      <button type="button" class="dia-volver" data-accion="detalle-volver">${CHEV}<span>${det.modo === 'nuevo' ? 'Buscar' : 'Diario'}</span></button>
    </div>
    <h2 class="stitle dia-sub-titulo">${esc(det.nombre)}</h2>
    ${campo}
    ${det.editable ? `<div class="dia-vivo" data-zona="detalle-macros" aria-live="polite">${htmlVivo()}</div>` : ''}
    ${det.alimento?.fuente === 'Open Food Facts' ? '<p class="dia-vacio-s dia-off-nota">Datos de Open Food Facts, cargados por voluntarios: revisa que coincidan con la etiqueta.</p>' : ''}
    <div class="dia-campo">
      <div class="sec-lbl">Comida</div>
      <div class="sub-toggle" role="group" aria-label="Comida del día">
        ${COMIDAS.map(c => `<button type="button" class="st-btn${det.comida === c ? ' st-active' : ''}" data-accion="comida-pill" data-comida="${c}" aria-pressed="${det.comida === c}">${COMIDA_LBL[c]}</button>`).join('')}
      </div>
    </div>
    <button type="button" class="btn btn-main dia-cta" data-accion="detalle-confirmar">${cta}</button>
    ${det.modo === 'editar' ? '<button type="button" class="btn btn-ghost dia-cta dia-danger" data-accion="detalle-quitar">Quitar del diario</button>' : ''}`;
}

// ── Vista semanal ────────────────────────────────────────────────────────────

function htmlSemana() {
  const hoy = almacen.hoyISO();
  const dias = [];
  for (let i = 6; i >= 0; i--) dias.push(sumarDias(hoy, -i));
  const { filas, prom, n, hoyExcluido, soloHoy } = resumenSemana(estado.diario, dias, hoy);
  const volver = `<div class="dia-sub-hd">
      <button type="button" class="dia-volver" data-accion="volver-dia">${CHEV}<span>Diario</span></button>
    </div>
    <h2 class="stitle dia-sub-titulo">Tu semana</h2>
    <div class="ssub">${etiquetaFecha(dias[0]).replace('Hoy · ', '').replace('Ayer · ', '')} — ${etiquetaFecha(hoy).replace('Hoy · ', '')}</div>`;
  if (!n) {
    return `${volver}<p class="dia-estado dia-vacio-s">Aún no registras nada en los últimos 7 días. Lo que agregues al diario aparecerá aquí como promedio.</p>`;
  }
  // Promedio sobre los días CON registro: los días en blanco no son ceros de
  // consumo, son días sin datos, y meterlos hundiría el promedio sin razón.
  const meta = getMeta ? getMeta() : null;
  const md = meta ? metaDelDia(meta, estado.perfil) : null;
  const hayMeta = md && !md.pendiente;
  const barras = hayMeta
    ? `<div class="dia-barras dia-sem-barras">
        ${htmlBarra('Kcal', 'dia-bk', prom.kcal, md.kcal, 'kcal', true)}
        ${htmlBarra('Proteína', 'bp', prom.prot, md.prot, 'g', true)}
        ${htmlBarra('Carbos', 'bc', prom.carb, md.carb, 'g', true)}
        ${htmlBarra('Grasas', 'bg2', prom.gras, md.gras, 'g', true)}
      </div>`
    : `<p class="dia-vacio-s dia-restante">Promedio: ${Math.round(prom.kcal)} kcal · ${txtMacros(prom, Math.round)}. Define tu meta en Pedir para comparar.</p>`;
  const nota = soloHoy
    ? 'Solo hay registro de hoy, que sigue en curso.'
    : `Promedio de ${n === 1 ? '1 día' : n + ' días'} con registro de los últimos 7.${hoyExcluido ? ' Hoy no cuenta: sigue en curso.' : ''}`;
  // Una fila por día: su barra se llena contra la meta de kcal (sin meta,
  // contra el día más alto de la semana, solo para comparar entre días).
  const tope = hayMeta ? md.kcal : Math.max(...filas.map(d => d.kcal));
  const porDia = filas.map(d => {
    const [a, m, dd] = d.fecha.split('-').map(Number);
    const lbl = new Date(a, m - 1, dd).toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric' }).replace(',', '');
    const esHoy = d.fecha === hoy;
    const cifra = d.conRegistro ? `${Math.round(d.kcal)} kcal` : 'sin registro';
    return `<li class="dia-sem-dia">
      <span class="dia-sem-lbl">${lbl}${esHoy ? '<span class="dia-sem-hoy">hoy, en curso</span>' : ''}</span>
      <div class="bar-bg"><div class="bar-fill dia-bk" style="transform:scaleX(${tope > 0 ? Math.min(1, d.kcal / tope) : 0})"></div></div>
      <span class="dia-sem-kcal${d.conRegistro ? '' : ' dia-sem-sin'}">${cifra}</span>
    </li>`;
  }).join('');
  return `${volver}
    <section class="gap-wrap dia-progreso" aria-label="Promedios de la semana">
      <div class="gap-hd dia-progreso-hd"><span>Promedio diario vs tu meta</span></div>
      ${barras}
      <p class="dia-restante">${nota}</p>
    </section>
    <section class="gap-wrap" aria-label="Calorías de cada día">
      <div class="gap-hd"><span>Día por día${hayMeta ? ` · meta ${Math.round(md.kcal)} kcal` : ''}</span></div>
      <ul class="dia-lista dia-sem-dias">${porDia}</ul>
    </section>`;
}

// ── Calendario del mes ───────────────────────────────────────────────────────
// Se abre tocando la fecha. Verde = en tu meta, rojo = fuera, sin color = sin
// registro. Hoy no se califica (sigue en curso) y el futuro no se toca.

function htmlCalendario() {
  const hoy = almacen.hoyISO();
  const [a, m] = mesCal.split('-').map(Number);
  const meta = getMeta ? getMeta() : null;
  const md = meta ? metaDelDia(meta, estado.perfil) : null;
  const metaKcal = md && !md.pendiente ? md.kcal : 0;
  const mesTxt = new Date(a, m - 1, 1).toLocaleDateString('es-MX', { month: 'long' });
  const titulo = new Date(a, m - 1, 1).toLocaleDateString('es-MX', { month: 'long', year: 'numeric' }).replace(' de ', ' ');
  const cuenta = { meta: 0, fuera: 0 };
  const celdas = semanasDelMes(a, m).flat().map(f => {
    if (!f) return '<span class="dia-cal-hueco" aria-hidden="true"></span>';
    const n = Number(f.slice(8));
    if (f > hoy) return `<span class="dia-cal-dia dia-cal-futuro" aria-hidden="true">${n}</span>`;
    const v = veredictoDia(estado.diario[f], metaKcal);
    const est = f === hoy && v.estado !== 'sin' ? 'curso' : v.estado;
    if (est === 'meta' || est === 'fuera') cuenta[est]++;
    const txt = { meta: 'en tu meta', fuera: v.dif < 0 ? 'debajo de tu meta' : 'arriba de tu meta',
      sin: 'sin registro', registro: 'con registro', curso: 'hoy, en curso' }[est];
    const kcal = v.estado === 'sin' ? '' : `, ${Math.round(v.kcal)} kcal`;
    return `<button type="button" class="dia-cal-dia dia-cal-${est}${f === hoy ? ' dia-cal-hoy' : ''}${f === fecha ? ' dia-cal-sel' : ''}" data-accion="cal-dia" data-fecha="${f}" aria-label="${n} de ${mesTxt}: ${txt}${kcal}">${n}</button>`;
  }).join('');
  const resumen = metaKcal
    ? `<p class="dia-cal-resumen"><b class="dia-cal-n-meta">${cuenta.meta}</b> ${cuenta.meta === 1 ? 'día' : 'días'} en tu meta · <b class="dia-cal-n-fuera">${cuenta.fuera}</b> fuera</p>`
    : '<p class="dia-vacio-s dia-restante">Define tu meta en Pedir para ver en verde los días que la cumpliste.</p>';
  return `<div class="dia-sub-hd">
      <button type="button" class="dia-volver" data-accion="volver-dia">${CHEV}<span>Diario</span></button>
    </div>
    <h2 class="stitle dia-sub-titulo">Tu mes</h2>
    <section class="gap-wrap dia-cal" aria-label="Calendario de ${titulo}">
      <div class="dia-fechas dia-cal-nav">
        <button type="button" class="dia-fecha-btn" data-accion="cal-prev" aria-label="Mes anterior">${CHEV}</button>
        <div class="dia-fecha-centro"><span class="dia-fecha-lbl dia-cal-mes">${titulo}</span></div>
        <button type="button" class="dia-fecha-btn dia-fecha-sig" data-accion="cal-next" aria-label="Mes siguiente" ${mesCal >= hoy.slice(0, 7) ? 'disabled' : ''}>${CHEV}</button>
      </div>
      ${resumen}
      <div class="dia-cal-grid">
        ${['D', 'L', 'M', 'M', 'J', 'V', 'S'].map(d => `<span class="dia-cal-sem" aria-hidden="true">${d}</span>`).join('')}
        ${celdas}
      </div>
      <ul class="dia-cal-ley" aria-label="Qué significa cada color">
        <li><i class="dia-cal-meta"></i>En tu meta (±10 %)</li>
        <li><i class="dia-cal-fuera"></i>Fuera de tu meta</li>
        <li><i class="dia-cal-sin"></i>Sin registro</li>
      </ul>
      <p class="dia-restante">Toca un día para ver lo que comiste.</p>
    </section>`;
}

// ── Render y eventos (delegados: el innerHTML cambia, los listeners no) ──────

// Re-render con innerHTML tira el foco del teclado a <body>: activar una
// píldora de porción obligaba a re-tabular desde el principio. Esto describe
// el control activo por sus data-atributos y lo re-enfoca en el DOM nuevo.
function selectorFoco(el) {
  if (!el || el === document.body || !(raiz && raiz.contains(el))) return null;
  if (el.id) return '#' + CSS.escape(el.id);
  const d = el.dataset || {};
  const attrs = ['accion', 'id', 'idx', 'comida', 'n', 'rol'].filter(k => d[k] !== undefined)
    .map(k => `[data-${k}="${CSS.escape(d[k])}"]`).join('');
  return attrs ? el.tagName.toLowerCase() + attrs : null;
}

function render() {
  const zona = raiz && raiz.querySelector('[data-zona="vista"]');
  if (!zona) return;
  const foco = selectorFoco(document.activeElement);
  if (vista === 'buscar') zona.innerHTML = htmlBuscar();
  else if (vista === 'detalle') zona.innerHTML = htmlDetalle();
  else if (vista === 'semana') zona.innerHTML = htmlSemana();
  else if (vista === 'calendario') zona.innerHTML = htmlCalendario();
  else if (vista === 'manual') zona.innerHTML = htmlManual();
  else zona.innerHTML = htmlDia();
  if (vista === 'buscar' && enfocarBuscador) {
    enfocarBuscador = false;
    zona.querySelector('[data-rol="buscar-input"]')?.focus();
  } else if (foco) {
    zona.querySelector(foco)?.focus({ preventScroll: true });
  }
}

function escanear() {
  cargarCodigos();   // en paralelo con la cámara: listo cuando haya lectura
  import('./escaner.js').then(m => m.abrirEscaner({ alLeer: codigoLeido }));
}

// «Desliza para escanear» (5-dic-2026): el mismo gesto que «Empezar» en Entrenar.
// Arrastrar la perilla hasta el final abre la cámara; un toque suelto no hace nada.
// Con teclado o lector de pantalla (clic sin puntero) basta Enter: escanear no borra nada.
let arrastre = null;   // { pista, x0, x, max }
function ponerDesliza(pista, x, max) {
  pista.style.setProperty('--x', `${x}px`);
  pista.style.setProperty('--p', max > 0 ? x / max : 0);
}
function alTomarDesliza(ev) {
  const perilla = ev.target.closest?.('.dia-desliza-perilla');
  if (!perilla) return;
  const pista = perilla.parentElement;
  arrastre = { pista, x0: ev.clientX, x: 0, max: pista.clientWidth - perilla.offsetWidth - 8 };
  pista.classList.add('dia-desliza-toma');
  perilla.setPointerCapture?.(ev.pointerId);
}
function alMoverDesliza(ev) {
  if (!arrastre) return;
  arrastre.x = Math.max(0, Math.min(arrastre.max, ev.clientX - arrastre.x0));
  ponerDesliza(arrastre.pista, arrastre.x, arrastre.max);
}
function alSoltarDesliza(completo) {
  if (!arrastre) return;
  const { pista, x, max } = arrastre;
  arrastre = null;
  pista.classList.remove('dia-desliza-toma');
  if (completo && max > 0 && x >= max * 0.92) {
    ponerDesliza(pista, max, max);
    setTimeout(() => { escanear(); ponerDesliza(pista, 0, max); }, 160);
  } else ponerDesliza(pista, 0, max);
}

function alClick(ev) {
  if (ev.target.closest?.('.dia-desliza-perilla') && ev.detail === 0) { escanear(); return; }
  alFoco(ev);
  const btn = ev.target.closest('[data-accion]');
  if (!btn) return;
  const a = btn.dataset.accion;
  switch (a) {
    case 'fecha-prev':
      ocultarToast();
      fecha = sumarDias(fecha, -1);
      render();
      break;
    case 'fecha-next':
      // Tope en hoy: el diario registra lo comido, no planifica el futuro.
      if (fecha !== almacen.hoyISO()) { ocultarToast(); fecha = sumarDias(fecha, 1); render(); }
      break;
    case 'fecha-hoy':
      ocultarToast();
      fecha = almacen.hoyISO();
      render();
      break;
    case 'ir-pedir':
      // La navegación es del shell: se toca SU botón en vez de llamar a un
      // global, así este módulo no asume cómo se llama la función de pestañas.
      if (typeof globalThis.crearPerfil === 'function') globalThis.crearPerfil('diario');
      else document.getElementById('tab-pedir')?.click();
      break;
    case 'abrir-buscar':
      comidaDestino = COMIDAS.includes(btn.dataset.comida) ? btn.dataset.comida : almacen.comidaPorHora();
      consulta = '';
      enfocarBuscador = true;
      cargarBase();
      irVista('buscar');
      break;
    case 'volver-dia':
      irVista('dia');
      break;
    case 'escanear':
      escanear();
      break;
    case 'codigo-escrito':
      import('./escaner.js').then(m => {
        const c = m.normalizarCodigo(btn.dataset.codigo);
        if (c) codigoLeido(c);
      });
      break;
    case 'reintentar-base':
      cargarBase();
      render();
      break;
    case 'chip':
      agregarDesdeChip(btn.dataset.id);
      break;
    case 'resultado': {
      const al = base && base.find(x => String(x.id) === btn.dataset.id);
      if (al) abrirDetalleNuevo(al);
      break;
    }
    case 'editar-entrada':
      abrirDetalleEdicion(fecha, btn.dataset.comida, Number(btn.dataset.indice));
      break;
    case 'repetir-ayer':
      repetirAyer(btn.dataset.comida);
      break;
    case 'ver-semana':
      irVista('semana');
      break;
    case 'ver-calendario':
      mesCal = fecha.slice(0, 7);
      irVista('calendario');
      break;
    case 'cal-prev':
    case 'cal-next': {
      const [ca, cm] = mesCal.split('-').map(Number);
      const nuevo = almacen.hoyISO(new Date(ca, cm - 1 + (a === 'cal-next' ? 1 : -1), 1).getTime()).slice(0, 7);
      if (a === 'cal-prev' || nuevo <= almacen.hoyISO().slice(0, 7)) { mesCal = nuevo; render(); }
      break;
    }
    case 'cal-dia':
      fecha = btn.dataset.fecha;
      irVista('dia');
      break;
    case 'comidas-dia': {
      const n = Number(btn.dataset.n);
      // Si el perfil es null (meta importada sin perfil), el spread arranca de
      // {}: la respuesta vale esta sesión aunque migrar() no pueda retenerla.
      estado = almacen.guardarPerfil(estado, { ...(estado.perfil ?? {}), comidasDiario: n });
      persistir();
      render();
      break;
    }
    case 'porcion': {
      const idx = Number(btn.dataset.idx);
      const gramosActuales = macrosDeCantidad(det.alimento, det.cantidad, det.porcion).gramos;
      if (idx < 0) {
        // A gramos conservando la cantidad real: cambiar de unidad no debe
        // cambiar lo que hay en el plato.
        det.porcion = null;
        det.cantidad = gramosActuales || 100;
      } else {
        const p = det.alimento.porciones[idx];
        det.porcion = { nombre: p.nombre, g: p.g };
        det.cantidad = gramosActuales > 0 ? Math.max(0.5, Math.round((gramosActuales / p.g) * 2) / 2) : 1;
      }
      render();
      break;
    }
    case 'cant-menos':
    case 'cant-mas':
      det.cantidad = cantidadVecina(det.cantidad, pasoCantidad(), a === 'cant-mas');
      render();
      break;
    case 'comida-pill':
      det.comida = btn.dataset.comida;
      render();
      break;
    case 'ver-mas': {
      verMasSeccion = btn.dataset.seccion;
      const zona = raiz.querySelector('[data-zona="resultados"]');
      if (zona) zona.innerHTML = htmlResultados();
      break;
    }
    case 'manual':
      manual = manualVacio({ nombre: consulta.trim() });
      irVista('manual');
      break;
    case 'manual-modo':
      manual.modo = btn.dataset.modo === 'kcal' ? 'kcal' : 'macros';
      render();
      break;
    case 'manual-volver':
      irVista('buscar');
      break;
    case 'manual-confirmar':
      confirmarManual();
      break;
    case 'detalle-volver':
      irVista(det.modo === 'nuevo' ? 'buscar' : 'dia');
      break;
    case 'detalle-confirmar':
      confirmarDetalle();
      break;
    case 'detalle-quitar':
      quitarDesdeDetalle();
      break;
    case 'exportar':
      exportarRespaldo();
      break;
    case 'importar-elegir':
      raiz.querySelector('[data-rol="importar-file"]')?.click();
      break;
    case 'importar-confirmar':
      confirmarImportacion();
      break;
    case 'importar-cancelar':
      importPendiente = null;
      importError = '';
      render();
      break;
    case 'datos-toggle':
      // El click llega ANTES de que el navegador alterne el <details>: el
      // estado que hay que recordar es el contrario del actual.
      importOk = false;
      datosAbierto = !btn.closest('details').open;
      break;
    case 'deshacer':
    case 'toast-cambiar': {
      const fn = a === 'deshacer' ? deshacerFn : cambiarFn;
      ocultarToast();
      if (fn) fn();
      break;
    }
  }
}

function alInput(ev) {
  const rol = ev.target.dataset && ev.target.dataset.rol;
  if (rol === 'buscar-input') {
    consulta = ev.target.value;
    verMasSeccion = null;
    // Solo la zona de resultados: repintar el campo mataría el foco y el cursor.
    // Espera un respiro entre teclas (como la biblioteca de Entrenar): buscar en
    // 1 496 alimentos por cada letra trababa el teclado.
    clearTimeout(ev.target._t);
    ev.target._t = setTimeout(() => {
      const zona = raiz.querySelector('[data-zona="resultados"]');
      if (zona) zona.innerHTML = htmlResultados();
      anunciarResultados();
    }, 160);
    // Repetir y los chips viven fuera de esa zona: con texto se ocultan, sin texto vuelven.
    const sug = raiz.querySelector('[data-zona="sugeridos"]');
    if (sug) sug.hidden = normalizarTexto(consulta) !== '';
  } else if (rol === 'manual-campo') {
    manual[ev.target.dataset.campo] = ev.target.value;
    const z = raiz.querySelector('[data-zona="manual-kcal"]');
    if (z) z.textContent = textoManualKcal();
    const est = raiz.querySelector('[data-zona="manual-est"]');
    if (est) est.textContent = textoManualEst();
  } else if (rol === 'detalle-cantidad') {
    const c = raiz.querySelector('#dia-cantidad');
    if (c && c.getAttribute('aria-invalid') === 'true') { c.removeAttribute('aria-invalid'); raiz.querySelector('#dia-cant-error')?.remove(); }
    det.cantidad = parseFloat(ev.target.value);
    raiz.querySelector('[data-accion="cant-menos"]')?.toggleAttribute('disabled', !(det.cantidad > pasoCantidad()));
    const zona = raiz.querySelector('[data-zona="detalle-macros"]');
    if (zona) zona.innerHTML = htmlVivo();
  }
}

// Al enfocar o tocar la cantidad se selecciona el número entero: lo tecleado
// lo REEMPLAZA (antes «1» + «1.5» daba 11.5 tazas). También en el click: un
// segundo toque con el campo ya enfocado no dispara focus, y Safari deshace
// la selección del focus al soltar el dedo.
function alFoco(ev) {
  if (ev.target.dataset?.rol === 'detalle-cantidad') ev.target.select();
}

function alChange(ev) {
  if (!ev.target.dataset || ev.target.dataset.rol !== 'importar-file') return;
  const archivo = ev.target.files && ev.target.files[0];
  // El value se limpia para poder reelegir el MISMO archivo tras un error.
  ev.target.value = '';
  if (archivo) recibirArchivo(archivo);
}

// ── Contrato con el shell ────────────────────────────────────────────────────

export function initDiario(opts) {
  raiz = opts.raiz;
  getMeta = opts.getMeta;
  estado = almacen.cargar();
  fecha = almacen.hoyISO();
  vista = 'dia';
  // El toast vive FUERA de la zona de vista: un render no se lo lleva.
  raiz.innerHTML = '<div class="dia-wrap" data-zona="vista"></div><div data-zona="toast"></div>';
  if (raizCableada !== raiz) {
    raiz.addEventListener('click', alClick);
    raiz.addEventListener('input', alInput);
    raiz.addEventListener('change', alChange);
    raiz.addEventListener('focusin', alFoco);
    raiz.addEventListener('pointerdown', alTomarDesliza);
    document.addEventListener('pointermove', alMoverDesliza);
    document.addEventListener('pointerup', () => alSoltarDesliza(true));
    document.addEventListener('pointercancel', () => alSoltarDesliza(false));
    // Con la app abierta en dos pestañas, lo registrado en una no se pierde
    // por un persistir() de la otra con memoria vieja: se relee al instante
    // (sin sacar al usuario de la subpantalla en la que está).
    window.addEventListener('storage', e => { if (e.key === almacen.CLAVE) releer(); });
    raizCableada = raiz;
  }
  render();
}

// Relee el almacén entero (Pedir u otra pestaña del navegador pudieron
// cambiarlo) y repinta la vista actual. Si se editaba una entrada que ya no
// existe, se vuelve al día.
function releer() {
  if (!raiz) return;
  estado = almacen.cargar();
  if (vista === 'detalle' && det && det.ref) {
    const { fecha: f, comida: c, indice } = det.ref;
    if (!estado.diario[f]?.[c]?.[indice]) vista = 'dia';
  }
  render();
}

// El shell llama esto al volver a la pestaña (o al tocarla otra vez): abre
// SIEMPRE el día. Recordar la subpantalla dejaba a la gente en un «Agregar a
// cena» o en la edición de un alimento de ayer sin saber cómo llegó ahí.
export function refrescar() {
  vista = 'dia';
  releer();
}
