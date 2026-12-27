import { existsSync, readFileSync } from 'node:fs';
import { db, get, run } from './db.js';
import { fixtures } from './fixtures.js';
import { canonAllergen } from './safety.js';

/** Reads the first key that exists, so small differences in dataset field names still load. */
const pick = (o: any, ...keys: string[]) => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null && v !== '');
const need = (o: any, ...keys: string[]) => {
  const v = pick(o, ...keys);
  if (v === undefined) throw new Error(`Dataset record is missing "${keys[0]}": ${JSON.stringify(o).slice(0, 200)}`);
  return v;
};
const bool = (v: any) => (v === true || v === 1 || /^(true|yes|1|veg)$/i.test(String(v)) ? 1 : 0);
const list = (v: any): string[] => (Array.isArray(v) ? v : String(v).split(/[|;,]/)).map((s) => String(s).trim()).filter(Boolean);
const SPICE: Record<string, number> = { none: 0, mild: 1, low: 1, medium: 2, spicy: 3, hot: 3, high: 3, 'very hot': 4 };

export function loadData(): { restaurants: any[]; dishes: any[]; source: string } {
  const dir = process.env.DATA_DIR ?? 'data';
  if (existsSync(`${dir}/restaurants.json`) && existsSync(`${dir}/dishes.json`)) {
    const read = (f: string, key: string) => {
      const j = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      return Array.isArray(j) ? j : j[key];
    };
    return { restaurants: read('restaurants.json', 'restaurants'), dishes: read('dishes.json', 'dishes'), source: dir };
  }
  return { ...fixtures(), source: 'built-in sample data' };
}

export function seed(force = false) {
  if (!force && get<{ n: number }>('SELECT count(*) n FROM restaurants')!.n > 0) return;
  const { restaurants, dishes, source } = loadData();
  db.exec('BEGIN');
  try {
    for (const r of restaurants) {
      const loc = pick(r, 'location') ?? r;
      const open = pick(r, 'is_open', 'isOpen', 'open');
      run(
        'INSERT OR REPLACE INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        String(need(r, 'id', 'restaurant_id')),
        String(need(r, 'name')),
        String(pick(loc, 'city') ?? pick(r, 'city') ?? 'unknown'),
        pick(loc, 'lat', 'latitude') ?? null,
        pick(loc, 'lon', 'lng', 'longitude') ?? null,
        JSON.stringify(list(pick(r, 'cuisines', 'cuisine') ?? [])),
        Number(pick(r, 'rating') ?? 0),
        String(pick(r, 'description') ?? ''),
        pick(r, 'opens', 'open_time', 'opening_time') ?? null,
        pick(r, 'closes', 'close_time', 'closing_time') ?? null,
        open === undefined ? 1 : bool(open),
      );
    }
    for (const d of dishes) {
      const veg = pick(d, 'veg', 'is_veg', 'isVeg') ?? pick(d, 'diet', 'veg_type', 'type');
      if (veg === undefined) throw new Error(`Dish has no veg/non-veg field: ${JSON.stringify(d).slice(0, 200)}`);
      const allergens = d.allergens === undefined || d.allergens === null ? null : list(d.allergens).filter((a) => a.toLowerCase() !== 'none');
      const egg = bool(pick(d, 'contains_egg', 'is_egg') ?? false) || (allergens?.some((a) => canonAllergen(a) === 'egg') ? 1 : 0);
      const spice = pick(d, 'spice_level', 'spice', 'spiceLevel') ?? 0;
      run(
        'INSERT OR REPLACE INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        String(need(d, 'id', 'dish_id')),
        String(need(d, 'restaurant_id', 'restaurantId')),
        String(need(d, 'name')),
        String(pick(d, 'cuisine') ?? ''),
        bool(veg),
        bool(pick(d, 'jain', 'jain_friendly', 'is_jain', 'isJainFriendly') ?? false),
        egg,
        typeof spice === 'number' ? spice : (SPICE[String(spice).toLowerCase()] ?? (Number(spice) || 0)),
        allergens === null ? null : JSON.stringify(allergens),
        Number(need(d, 'price')),
        Number(pick(d, 'prep_time_min', 'prep_time', 'prep_minutes', 'prepTime') ?? 20),
        Number(pick(d, 'rating') ?? 0),
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  console.log(`Seeded ${restaurants.length} restaurants and ${dishes.length} dishes from ${source}`);
}
