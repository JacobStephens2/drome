#!/usr/bin/env node
// Checks season files: structure, dates, lengths, unique references, calendar labels.
//   node web/src/seasons/check.mjs            every *.json in this folder
//   node web/src/seasons/check.mjs FILE...    only these files
// It does not check quotations: the Bible text is deliberately not in this repository.
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DAY_MS = 86_400_000;
const SEASON_KEYS = ['id', 'name', 'status', 'start_date', 'length_days', 'intro', 'about', 'sources', 'days'];
const DAY_KEYS = ['day', 'date', 'label', 'title', 'verse', 'ref', 'thought', 'do'];
const MAX_WORDS = { title: 5, verse: 35, thought: 45, do: 14 };
const BOOKS = `Genesis|Exodus|Leviticus|Numbers|Deuteronomy|Joshua|Judges|Ruth|1 Samuel|2 Samuel|1 Kings|2 Kings|
1 Chronicles|2 Chronicles|Ezra|Nehemiah|Esther|Job|Psalm|Proverbs|Ecclesiastes|Song of Solomon|Isaiah|Jeremiah|
Lamentations|Ezekiel|Daniel|Hosea|Joel|Amos|Obadiah|Jonah|Micah|Nahum|Habakkuk|Zephaniah|Haggai|Zechariah|Malachi|
Matthew|Mark|Luke|John|Acts|Romans|1 Corinthians|2 Corinthians|Galatians|Ephesians|Philippians|Colossians|
1 Thessalonians|2 Thessalonians|1 Timothy|2 Timothy|Titus|Philemon|Hebrews|James|1 Peter|2 Peter|1 John|2 John|
3 John|Jude|Revelation`.replace(/\n/g, '').split('|');
const ORDINALS = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TRADEMARK = /\b75\W*h[a]rd\b/i; // a third party's trademark; never in Drome

const sentences = (s) => (s.match(/[.!?][”’)]*(?=\s+[“(\p{Lu}]|$)/gu) ?? []).length;
const words = (s) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Western Easter (Gregorian computus, Meeus/Jones/Butcher), as UTC milliseconds. */
export function easter(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

/** The label a date carries between Ash Wednesday and the eve of Pentecost. */
export function lentLabel(ms) {
  const fromEaster = Math.round((ms - easter(new Date(ms).getUTCFullYear())) / DAY_MS);
  const weekday = WEEKDAYS[new Date(ms).getUTCDay()];
  const fixed = {
    '-46': 'Ash Wednesday', '-7': 'Palm Sunday', '-6': 'Monday of Holy Week', '-5': 'Tuesday of Holy Week',
    '-4': 'Wednesday of Holy Week', '-3': 'Holy Thursday', '-2': 'Good Friday', '-1': 'Holy Saturday', 0: 'Easter Sunday',
  }[fromEaster];
  if (fixed) return fixed;
  if (fromEaster < -46 || fromEaster > 48) return null;
  if (fromEaster < -42) return `${weekday} after Ash Wednesday`;
  const season = fromEaster < 0 ? 'Lent' : 'Easter';
  if (season === 'Easter' && fromEaster < 7) return `${weekday} of Easter week`;
  const nth = ORDINALS[Math.floor((season === 'Lent' ? fromEaster + 42 : fromEaster) / 7)];
  return weekday === 'Sunday' ? `${nth} Sunday of ${season}` : `${weekday}, ${nth.toLowerCase()} week of ${season}`;
}

export function checkSeason(season, fileId) {
  const errors = [];
  const bad = (where, what) => errors.push(`${where}: ${what}`);
  const keys = (o, want, where) => {
    for (const k of want) if (!(k in o)) bad(where, `missing "${k}"`);
    for (const k of Object.keys(o)) if (!want.includes(k)) bad(where, `unknown key "${k}"`);
  };
  const text = (o, k, where) => {
    const v = o[k];
    if (typeof v !== 'string' || !v.trim()) { bad(where, `"${k}" must be non-empty text`); return ''; }
    if (v !== v.trim() || /\s{2,}|[\n\t]/.test(v)) bad(where, `"${k}" has stray spaces`);
    if (/['"]|\.\.\./.test(v)) bad(where, `"${k}" uses straight quotes or three dots; use ’ “ ” …`);
    if ((v.match(/“/g) ?? []).length !== (v.match(/”/g) ?? []).length) bad(where, `"${k}" has unbalanced quotation marks`);
    if (TRADEMARK.test(v)) bad(where, `"${k}" uses a third party's trademark`);
    return v;
  };

  if (!season || typeof season !== 'object' || Array.isArray(season)) return ['season: not a JSON object'];
  keys(season, SEASON_KEYS, 'season');
  for (const k of ['name', 'intro', 'about', 'sources']) text(season, k, 'season');
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(season.id ?? '')) bad('season', 'id must be lower-case-with-dashes');
  if (fileId !== undefined && season.id !== fileId) bad('season', `id "${season.id}" does not match the file name "${fileId}"`);
  if (!['draft', 'approved'].includes(season.status)) bad('season', 'status must be "draft" or "approved"');
  const start = Date.parse(`${season.start_date}T00:00:00Z`);
  if (Number.isNaN(start) || iso(start) !== season.start_date) bad('season', 'start_date must be a real YYYY-MM-DD date');
  if (season.length_days !== 75) bad('season', 'length_days must be 75');
  if (!Array.isArray(season.days)) { bad('season', 'days must be a list'); return errors; }
  if (season.days.length !== season.length_days) bad('season', `${season.days.length} days, expected ${season.length_days}`);

  const lentYear = /^lent-(\d{4})$/.exec(season.id ?? '')?.[1];
  if (lentYear && start !== easter(Number(lentYear)) - 46 * DAY_MS) {
    bad('season', `Ash Wednesday ${lentYear} is ${iso(easter(Number(lentYear)) - 46 * DAY_MS)}`);
  }

  const verses = new Map(); // "John 3:16" -> day that quotes it
  const seen = { title: new Map(), thought: new Map(), do: new Map() };
  season.days.forEach((day, i) => {
    const where = `day ${i + 1}`;
    if (!day || typeof day !== 'object') { bad(where, 'not an object'); return; }
    keys(day, DAY_KEYS, where);
    if (day.day !== i + 1) bad(where, `"day" is ${day.day}`);
    const ms = start + i * DAY_MS;
    if (!Number.isNaN(ms) && day.date !== iso(ms)) bad(where, `date is ${day.date}, expected ${iso(ms)}`);
    for (const k of ['label', 'title', 'verse', 'ref', 'thought', 'do']) {
      const v = text(day, k, where);
      if (MAX_WORDS[k] && words(v) > MAX_WORDS[k]) bad(where, `"${k}" has ${words(v)} words, limit ${MAX_WORDS[k]}`);
      if (seen[k]) {
        const same = seen[k].get(v.toLowerCase());
        if (same) bad(where, `"${k}" repeats day ${same}`);
        seen[k].set(v.toLowerCase(), i + 1);
      }
    }
    if (sentences(String(day.thought ?? '')) > 3) bad(where, '"thought" has more than 3 sentences');
    if (words(String(day.title ?? '')) < 2) bad(where, '"title" needs at least 2 words');
    if (lentYear && !Number.isNaN(ms) && day.label !== lentLabel(ms)) bad(where, `label is "${day.label}", calendar says "${lentLabel(ms)}"`);

    const ref = /^(.+) (\d+):(\d+)(?:-(\d+))?$/.exec(day.ref ?? '');
    if (!ref || !BOOKS.includes(ref[1])) bad(where, `cannot read reference "${day.ref}"`);
    else {
      const from = Number(ref[3]), to = Number(ref[4] ?? ref[3]);
      if (ref[4] && to <= from) bad(where, `reference "${day.ref}" runs backwards`);
      for (let v = from; v <= to; v++) {
        const key = `${ref[1]} ${ref[2]}:${v}`;
        if (verses.has(key)) bad(where, `${key} is already used on day ${verses.get(key)}`);
        verses.set(key, i + 1);
      }
    }
    if (lentYear && ['Ash Wednesday', 'Good Friday'].includes(day.label)) {
      if (!/shouldn’t fast|don’t fast/.test(day.thought ?? '')) bad(where, 'must say that whoever shouldn’t fast shouldn’t');
      if (!/keep drinking water/.test(day.thought ?? '')) bad(where, 'must say to keep drinking water');
    }
  });
  return errors;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const given = process.argv.slice(2);
  const files = given.length ? given : readdirSync(HERE).filter((f) => f.endsWith('.json')).map((f) => join(HERE, f));
  if (!files.length) { console.error('No season files found.'); process.exit(1); }
  let failed = false;
  for (const file of files) {
    let season, errors;
    try { season = JSON.parse(readFileSync(file, 'utf8')); errors = checkSeason(season, basename(file, '.json')); }
    catch (e) { errors = [e.message]; }
    if (errors.length) { failed = true; console.error(`${basename(file)}: ${errors.length} problem(s)`); for (const e of errors) console.error(`  ${e}`); }
    else console.log(`${basename(file)}: ok, ${season.days.length} days, ${season.start_date} to ${season.days.at(-1).date}, status ${season.status}`);
  }
  process.exit(failed ? 1 : 0);
}
