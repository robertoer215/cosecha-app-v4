"""Genera data/codigos.json (código de barras → macros) desde Open Food Facts.

Uso (una vez, o cuando se quiera actualizar la lista):
  curl -fLO https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz
  python3 scripts/codigos_off.py en.openfoodfacts.org.products.csv.gz

Solo productos vendidos en México con proteína, carbos y grasa por 100 g.
Datos: Open Food Facts, licencia ODbL (dar crédito en la app).
"""
import csv
import datetime
import gzip
import json
import math
import sys
from pathlib import Path

SALIDA = Path(__file__).resolve().parent.parent / 'data' / 'codigos.json'


def num(s):
    try:
        v = float(s)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def normalizar_codigo(c):
    """UPC-A (12) se guarda como EAN-13 con 0 al frente: así lo lee el escáner."""
    c = (c or '').strip()
    if not c.isdigit() or not 8 <= len(c) <= 14:
        return None
    return '0' + c if len(c) == 12 else c


def fila_a_producto(f):
    """Devuelve (codigo, [nombre, marca, kcal, p, c, g, porcion_g]) o None si no sirve."""
    if 'en:mexico' not in (f.get('countries_tags') or '').split(','):
        return None
    codigo = normalizar_codigo(f.get('code'))
    nombre = ' '.join((f.get('product_name') or '').split())[:80]
    p, c, g = num(f.get('proteins_100g')), num(f.get('carbohydrates_100g')), num(f.get('fat_100g'))
    if not codigo or not nombre or None in (p, c, g):
        return None
    if min(p, c, g) < 0 or max(p, c, g) > 100 or p + c + g > 105:
        return None
    kcal = num(f.get('energy-kcal_100g'))
    if kcal is None and num(f.get('energy_100g')) is not None:
        kcal = num(f.get('energy_100g')) / 4.184
    if kcal is None:
        kcal = 4 * p + 4 * c + 9 * g
    if not 0 <= kcal <= 950:
        return None
    marca = (f.get('brands') or '').split(',')[0].strip()[:40]
    porcion = num(f.get('serving_quantity'))
    porcion = round(porcion, 1) if porcion and 0 < porcion <= 2000 else None
    return codigo, [nombre, marca, round(kcal), round(p, 1), round(c, 1), round(g, 1), porcion]


def main(ruta):
    csv.field_size_limit(sys.maxsize)
    productos = {}
    with gzip.open(ruta, 'rt', encoding='utf-8', errors='replace', newline='') as fh:
        for f in csv.DictReader(fh, delimiter='\t', quoting=csv.QUOTE_NONE):
            r = fila_a_producto(f)
            if r:
                productos[r[0]] = r[1]
    datos = {
        'fuente': 'Open Food Facts',
        'licencia': 'ODbL 1.0',
        'fecha': datetime.date.today().isoformat(),
        'campos': ['nombre', 'marca', 'kcal', 'proteina_g', 'carbohidratos_g', 'grasa_g', 'porcion_g'],
        'productos': dict(sorted(productos.items())),
    }
    SALIDA.write_text(json.dumps(datos, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    print(f'{len(productos)} productos → {SALIDA} ({SALIDA.stat().st_size / 1e6:.1f} MB)')


if __name__ == '__main__':
    # Autoprueba mínima del filtro.
    base = {'countries_tags': 'en:mexico', 'code': '750100000001', 'product_name': 'Yogur',
            'proteins_100g': '3', 'carbohydrates_100g': '12', 'fat_100g': '2', 'serving_quantity': '125'}
    assert fila_a_producto(base) == ('0750100000001', ['Yogur', '', 78, 3.0, 12.0, 2.0, 125.0])
    assert fila_a_producto({**base, 'countries_tags': 'en:france'}) is None
    assert fila_a_producto({**base, 'fat_100g': ''}) is None
    main(sys.argv[1])
