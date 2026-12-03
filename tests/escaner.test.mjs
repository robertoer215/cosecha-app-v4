// Tests de las funciones puras del escáner (js/escaner.js) — correr con: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizarCodigo, alimentoDeCodigo } from '../js/escaner.js';
import { macrosDeCantidad } from '../js/diario.js';

test('normalizarCodigo: UPC-A pasa a EAN-13 y rechaza lo que no es código', () => {
  assert.equal(normalizarCodigo('7501055300075'), '7501055300075');
  assert.equal(normalizarCodigo('012345678905'), '0012345678905');
  assert.equal(normalizarCodigo(' 96385074 '), '96385074');
  assert.equal(normalizarCodigo('abc'), null);
  assert.equal(normalizarCodigo('123'), null);
  assert.equal(normalizarCodigo(null), null);
});

test('alimentoDeCodigo: fila compacta → alimento por 100 g con su porción', () => {
  const al = alimentoDeCodigo('7501000000001', ['Yogur natural', 'Lala', 61, 3.5, 4.7, 3.2, 125]);
  assert.equal(al.id, 'COD-7501000000001');
  assert.equal(al.nombre, 'Yogur natural · Lala');
  assert.deepEqual(al.porciones, [{ nombre: '1 porción (125 g)', g: 125 }]);
  // Una porción de 125 g escala los macros por 100 g como cualquier alimento de la base.
  const { gramos, macros } = macrosDeCantidad(al, 1, al.porciones[0]);
  assert.equal(gramos, 125);
  assert.deepEqual(macros, { prot: 4.4, carb: 5.9, gras: 4, kcalFuente: 76.3 });
});

test('alimentoDeCodigo: sin porción, sin marca repetida y sin fila', () => {
  const al = alimentoDeCodigo('1', ['Galletas Marías Gamesa', 'Gamesa', 440, 7, 72, 13, null]);
  assert.equal(al.nombre, 'Galletas Marías Gamesa');
  assert.deepEqual(al.porciones, []);
  assert.equal(alimentoDeCodigo('1', undefined), null);
});
