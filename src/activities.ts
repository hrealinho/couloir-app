// Activity types a track can be tagged with, and best-effort detection on import.

export type ActivityId =
  | 'hiking' | 'skitour' | 'ski' | 'nordic' | 'snowshoe' | 'climbing'
  | 'mountaineering' | 'trailrun' | 'mtb' | 'cycling' | 'other';

export const ACTIVITIES: { id: ActivityId; label: string; icon: string }[] = [
  { id: 'hiking', label: 'Hiking', icon: '🥾' },
  { id: 'skitour', label: 'Ski touring', icon: '⛷️' },
  { id: 'ski', label: 'Skiing (resort)', icon: '🚡' },
  { id: 'nordic', label: 'Nordic skiing', icon: '🎿' },
  { id: 'snowshoe', label: 'Snowshoeing', icon: '❄️' },
  { id: 'climbing', label: 'Climbing', icon: '🧗' },
  { id: 'mountaineering', label: 'Mountaineering', icon: '🏔️' },
  { id: 'trailrun', label: 'Trail running', icon: '🏃' },
  { id: 'mtb', label: 'Mountain biking', icon: '🚵' },
  { id: 'cycling', label: 'Cycling', icon: '🚴' },
  { id: 'other', label: 'Other', icon: '📍' },
];

export const activity = (id?: string | null) => ACTIVITIES.find((a) => a.id === id);

// FIT files say what sport they were recorded as (Garmin, COROS, Suunto…).
export function activityFromFit(sport?: string, subSport?: string): ActivityId | undefined {
  const s = (sport ?? '').toLowerCase(), sub = (subSport ?? '').toLowerCase();
  if (!s) return undefined;
  if (s.includes('alpineskiing') || s === 'alpine_skiing' || s.includes('backcountry'))
    return sub.includes('backcountry') || sub.includes('skimo') || sub.includes('tour') ? 'skitour' : 'ski';
  if (s.includes('crosscountryskiing') || s.includes('cross_country')) return 'nordic';
  if (s.includes('snowshoe')) return 'snowshoe';
  if (s.includes('climb') || s.includes('boulder')) return 'climbing';
  if (s.includes('mountaineering')) return 'mountaineering';
  if (s.includes('hiking') || s.includes('walking')) return 'hiking';
  if (s.includes('running')) return sub.includes('trail') ? 'trailrun' : 'trailrun';
  if (s.includes('cycling') || s.includes('biking')) return sub.includes('mountain') ? 'mtb' : 'cycling';
  if (s.includes('ski')) return 'ski';
  return undefined;
}

// GPX <type> (Garmin, Strava, many apps) or, failing that, strong words in the name.
const WORDS: [RegExp, ActivityId][] = [
  [/ski ?tour|skitour|esqu[ií] de (traves[ií]a|monta[ñn]a)|ski de rando|randonn[ée]e? ?[àa] ski|skimo|backcountry ski|splitboard/i, 'skitour'],
  [/via ferrata|ferrata|escalada|climb|escalade|bouldering|boulder/i, 'climbing'],
  [/raquetas|raquettes|snowshoe/i, 'snowshoe'],
  [/mountaineer|alpinismo|alpinisme/i, 'mountaineering'],
  [/trail ?run|carrera de monta|skyrun|\brun(ning)?\b|correr|course [àa] pied/i, 'trailrun'],
  [/\bmtb\b|mountain ?bike|btt\b|vtt\b/i, 'mtb'],
  [/hiking|hike|senderismo|randonn[ée]e|caminata|trekking|walk/i, 'hiking'],
  [/cycling|ciclismo|v[ée]lo|road ?bike|\bride\b/i, 'cycling'],
  [/nordic|cross.?country ski|esqu[ií] de fondo|ski de fond/i, 'nordic'],
  [/\bski(ing)?\b|esqu[ií]/i, 'ski'],
];
export function activityFromText(...texts: (string | undefined)[]): ActivityId | undefined {
  const t = texts.filter(Boolean).join(' ');
  if (!t) return undefined;
  for (const [re, id] of WORDS) if (re.test(t)) return id;
  return undefined;
}
