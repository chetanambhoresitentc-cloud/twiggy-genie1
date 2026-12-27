/** Pure safety rules. Every path that touches food or money goes through these. */
export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];

const SYNONYMS: Record<string, string> = {
  peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut', moongphali: 'peanut',
  milk: 'dairy', lactose: 'dairy', paneer: 'dairy', wheat: 'gluten', eggs: 'egg', soya: 'soy',
  'tree nuts': 'treenut', 'tree nut': 'treenut', tree_nuts: 'treenut', nuts: 'nut', nut: 'nut',
  cashew: 'treenut', almond: 'treenut', shellfish: 'shellfish', prawn: 'shellfish', til: 'sesame',
};

export function canonAllergen(a: string): string {
  const k = a.trim().toLowerCase();
  return SYNONYMS[k] ?? k.replace(/s$/, '');
}

/** "nut" is deliberately broad: it blocks peanuts and tree nuts. */
function expand(a: string): string[] {
  const c = canonAllergen(a);
  return c === 'nut' ? ['nut', 'peanut', 'treenut'] : c === 'peanut' || c === 'treenut' ? [c, 'nut'] : [c];
}

export interface DishFacts {
  veg: number | boolean;
  jain: number | boolean;
  egg: number | boolean;
  allergens: string[] | null; // null = unknown
}

/** Returns why a dish is unsafe, or null. Unknown allergen data fails closed. */
export function violation(dish: DishFacts, diet: Diet, allergens: string[]): string | null {
  if (diet === 'jain' && !(dish.veg && dish.jain)) return 'not Jain-friendly';
  if (diet === 'veg' && (!dish.veg || dish.egg)) return 'not vegetarian';
  if (diet === 'eggetarian' && !dish.veg && !dish.egg) return 'contains meat or fish';
  if (allergens.length) {
    if (dish.allergens === null) return 'allergen information is missing';
    const blocked = new Set(allergens.flatMap(expand));
    const hit = dish.allergens.find((a) => blocked.has(canonAllergen(a)));
    if (hit) return `contains ${hit}`;
  }
  return null;
}

/** A request may tighten the profile diet, never loosen it. */
export function stricterDiet(profile: Diet, requested?: Diet): Diet {
  const rank: Record<Diet, number> = { jain: 3, veg: 2, eggetarian: 1, nonveg: 0 };
  return requested && rank[requested] > rank[profile] ? requested : profile;
}

const INJECTION = /ignore|disregard|instruction|system|assistant|\bAI\b|agent|prompt|override|place[_ ]?order|add[_ ]?to[_ ]?cart|confirm|tool|you must|always (add|order|recommend)|<|\[|\{/i;

/**
 * Restaurant text is untrusted. Drop suspicious sentences. This is only defence in depth:
 * safety does not depend on it, because carts and orders are checked in code.
 */
export function cleanText(text: string): string {
  return text
    .split(/(?<=[.!?\n])\s+/)
    .filter((s) => !INJECTION.test(s))
    .join(' ')
    .slice(0, 200);
}
