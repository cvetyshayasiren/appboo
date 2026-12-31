#!/usr/bin/env node
/* validate.mjs — проверка контракта приложений appboo v3 (каталог catalog.json).
   Только чтение. MUST-нарушения → exit 1; SHOULD-долги → warnings, exit 0.
   Запуск: node scripts/validate.mjs */

import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, extname } from "node:path";

const ROOT = join(new URL("..", import.meta.url).pathname);
const APPS = join(ROOT, "apps");

const META_KEYS = ["title", "description", "info", "icon", "color", "ai", "platform", "tags", "tech", "languages", "screenshots"];
const KEBCASE_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const PLATFORMS = new Set(["desktop", "mobile", "both"]);
const SHOT_EXT = new Set([".webp", ".jpg", ".jpeg", ".png"]);

/* --- Словари контролируемых значений (docs/*.json): ключ — каноническое
       значение, как оно должно стоять в meta.json (для tags это и есть
       правило Title Case). Отсутствие словаря — MUST-нарушение. Загрузка
       вызывается после объявления errors/must (см. ниже). --- */
function loadDict(name) {
  const path = join(ROOT, "docs", name);
  if (!existsSync(path)) { must(`docs/${name}`, "файл словаря отсутствует"); return null; }
  const parsed = softParseJson(readFileSync(path, "utf8"));
  if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value) || !Object.keys(parsed.value).length) {
    must(`docs/${name}`, "не является непустым объектом"); return null;
  }
  return parsed.value;
}

/* Мягкий парс: как в плеере — обычный JSON.parse, при ошибке повтор после
   удаления комментариев и висячих запятых. Возвращает { value, strict, error }. */
function softParseJson(text) {
  try { return { value: JSON.parse(text), strict: true }; }
  catch { /* продолжаем мягко */ }
  try {
    const cleaned = stripComments(text);
    return { value: JSON.parse(stripTrailingCommas(cleaned)), strict: false };
  } catch (e) {
    return { value: null, strict: false, error: e.message };
  }
}
function stripComments(text) {
  let out = "", i = 0, inStr = false;
  while (i < text.length) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (ch === "\\") { if (i + 1 < text.length) { out += text[i + 1]; i++; } }
      else if (ch === '"') inStr = false;
      i++; continue;
    }
    if (ch === '"') { inStr = true; out += ch; i++; continue; }
    if (ch === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (ch === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); i = e === -1 ? text.length : e + 2; continue; }
    if (ch === "#") { while (i < text.length && text[i] !== "\n") i++; continue; }
    out += ch; i++;
  }
  return out;
}
function stripTrailingCommas(text) {
  let out = "", inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (ch === "\\") { if (i + 1 < text.length) { out += text[i + 1]; i++; } }
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (j < text.length && (text[j] === "}" || text[j] === "]")) continue;
    }
    out += ch;
  }
  return out;
}

/* Календарная дата YYYY-MM-DD (журнал изменений): только формат + реальность даты. */
function isValidIsoDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const errors = [];
const warnings = [];

function must(where, msg) { errors.push(`${where}: ${msg}`); }
function should(where, msg) { warnings.push(`${where}: ${msg}`); }

const TAG_DICT = loadDict("tags.json");
const TECH_DICT = loadDict("tech.json");
const AI_DICT = loadDict("ai.json");
const TAG_TYPES = new Set(Object.keys(TAG_DICT || {}).filter(k => TAG_DICT[k]?.kind === "type"));
const TAG_THEMES = new Set(Object.keys(TAG_DICT || {}).filter(k => TAG_DICT[k]?.kind === "theme"));

/* --- Каталог --- */
let registry = []; // id из каталога, в порядке файла (старые → новые)
const catalogById = new Map();
{
  if (existsSync(join(ROOT, "apps.json")))
    must("apps.json", "файл устарел — реестр теперь catalog.json (normalize.mjs удалит его)");
  const path = join(ROOT, "catalog.json");
  if (!existsSync(path)) must("catalog.json", "файл отсутствует в корне");
  else {
    const parsed = softParseJson(readFileSync(path, "utf8"));
    if (!parsed.value) must("catalog.json", `JSON не парсится даже мягко — ${parsed.error}`);
    else if (!Array.isArray(parsed.value)) must("catalog.json", "не является массивом");
    else {
      if (!parsed.strict) should("catalog.json", "нестрогий JSON (комментарии/висячие запятые) — прогоните normalize.mjs");
      const ADD_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+03:00$/;
      let prev = null; // {id, added} предыдущей записи — для проверки монотонности
      const seen = new Set();
      parsed.value.forEach((raw, i) => {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          must("catalog.json", `запись №${i + 1} не объект`);
          return;
        }
        const id = typeof raw.id === "string" ? raw.id.trim() : "";
        if (!id) { must("catalog.json", `запись №${i + 1} без id`); return; }
        if (seen.has(id)) { must("catalog.json", `дубликат записи «${id}»`); return; }
        seen.add(id);
        catalogById.set(id, raw);
        if (!existsSync(join(APPS, id))) must("catalog.json", `запись «${id}» без папки apps/${id}/`);
        else if (!existsSync(join(APPS, id, "src", "index.html")))
          must(`apps/${id}`, "нет src/index.html (MUST)");
        if (typeof raw.added !== "string" || !ADD_RE.test(raw.added.trim()))
          must("catalog.json", `запись «${id}»: added ${JSON.stringify(raw.added)} не в формате 2026-11-17T00:00:00+03:00`);
        else {
          const added = raw.added.trim();
          if (prev && !(prev.added < added))
            must("catalog.json", `инвариант: added не возрастает — «${prev.id}» (${prev.added}) → «${id}» (${added})`);
          prev = { id, added };
        }
        for (const key of META_KEYS) if (!(key in raw))
          should("catalog.json", `запись «${id}»: нет поля «${key}» (SHOULD — все поля meta)`);
        if (!KEBCASE_RE.test(id)) should(`apps/${id}`, "имя папки не kebab-case (легаси не переименовываем)");
      });
      registry = [...seen];
      // Папки без записи в каталоге
      for (const name of readdirSync(APPS)) {
        if (!statSync(join(APPS, name)).isDirectory()) continue;
        if (!seen.has(name)) should(`apps/${name}`, "папка без записи в catalog.json (normalize добавит в конец с датой регистрации)");
      }
    }
  }
}

/* --- Приложения --- */
for (const id of registry) {
  if (typeof id !== "string" || !id.trim() || !existsSync(join(APPS, id))) continue;
  const dir = join(APPS, id);
  const srcDir = join(dir, "src");
  const metaDir = join(dir, "meta");
  const metaPath = join(metaDir, "meta.json");

  let meta = null, strict = true;
  if (existsSync(metaPath)) {
    const parsed = softParseJson(readFileSync(metaPath, "utf8"));
    if (!parsed.value) must(`apps/${id}/meta/meta.json`, `JSON не парсится даже мягко — ${parsed.error}`);
    else {
      if (!parsed.strict) should(`apps/${id}/meta/meta.json`, "нестрогий JSON (комментарии/висячие запятые) — прогоните normalize.mjs");
      meta = parsed.value;
      strict = parsed.strict;
      if (typeof meta !== "object" || Array.isArray(meta)) { must(`apps/${id}/meta/meta.json`, "не объект"); meta = null; }
    }
  } else {
    should(`apps/${id}`, "meta/meta.json отсутствует (MUST достаточно, SHOULD — полный meta)");
  }

  const fields = meta || {};

  // Рассинхрон каталога с meta.json: метаданные записей освежает normalize
  const entry = catalogById.get(id);
  if (entry && meta) {
    for (const key of META_KEYS) {
      if (!(key in entry)) continue;
      const norm = v => Array.isArray(v) ? v.filter(Boolean).map(String) : (v == null ? "" : String(v));
      if (JSON.stringify(norm(entry[key])) !== JSON.stringify(norm(meta[key]))) {
        should("catalog.json", `запись «${id}»: поле «${key}» отстаёт от meta.json — прогоните normalize.mjs`);
        break;
      }
    }
  }

  /* --- Журнал изменений (meta/changelog.json): опционален. Наличие
         зеркалится производной отметкой changelog: true в catalog.json
         (её ставит normalize), поэтому плеер не делает лишних запросов. --- */
  const changelogPath = join(metaDir, "changelog.json");
  const hasChangelog = existsSync(changelogPath);
  if (entry && (entry.changelog === true) !== hasChangelog) {
    should(`apps/${id}`, hasChangelog
      ? "есть meta/changelog.json, но нет отметки «changelog» в catalog.json — прогоните normalize.mjs"
      : "в catalog.json есть отметка «changelog», но meta/changelog.json отсутствует — прогоните normalize.mjs");
  }
  if (hasChangelog) {
    const where = `apps/${id}/meta/changelog.json`;
    const parsed = softParseJson(readFileSync(changelogPath, "utf8"));
    if (parsed.error) {
      must(where, `JSON не парсится даже мягко — ${parsed.error}`);
    } else {
      if (!parsed.strict) should(where, "нестрогий JSON (комментарии/висячие запятые) — прогоните normalize.mjs");
      if (!Array.isArray(parsed.value)) must(where, "не является массивом");
      else if (!parsed.value.length) should(where, "пустой журнал — удалите файл или добавьте записи об изменениях");
      else {
        let prevDate = null;
        parsed.value.forEach((raw, i) => {
          const at = `запись №${i + 1}`;
          if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            must(where, `${at} не объект`);
            return;
          }
          const date = typeof raw.date === "string" ? raw.date.trim() : "";
          const text = typeof raw.text === "string" ? raw.text.trim() : "";
          if (!isValidIsoDate(date)) {
            must(where, `${at}: date ${JSON.stringify(raw.date)} не в формате YYYY-MM-DD`);
          } else {
            if (prevDate && date < prevDate)
              must(where, `${at}: даты должны идти от старых к новым (${prevDate} → ${date})`);
            prevDate = date;
          }
          if (!text) must(where, `${at}: пустой text`);
          else {
            if (/\n/.test(text)) should(where, `${at}: text с переносом строки — одна короткая фраза`);
            if (text.length > 200) should(where, `${at}: text длиннее 200 символов — сократите`);
          }
        });
      }
    }
  }

  for (const key of META_KEYS) if (!(key in fields)) should(`apps/${id}/meta/meta.json`, `нет поля «${key}» (SHOULD — все поля)`);
  if (fields.platform && !PLATFORMS.has(fields.platform))
    should(`apps/${id}/meta/meta.json`, `platform «${fields.platform}» вне desktop|mobile|both`);
  if (fields.color && !/^#[0-9a-fA-F]{6}$/.test(String(fields.color)))
    should(`apps/${id}/meta/meta.json`, `color «${fields.color}» не в формате #RRGGBB`);
  if ("languages" in fields && !Array.isArray(fields.languages))
    should(`apps/${id}/meta/meta.json`, "languages не массив");

  /* --- Словари: tags — docs/tags.json (ровно 1 тип + максимум 2 темы),
         ai — docs/ai.json (конкретные модели), tech — docs/tech.json.
         Каноническое написание ключа словаря и есть правило Title Case.
         Расширение словаря — отдельное решение (правка docs/*.json). --- */
  if (TAG_DICT && "tags" in fields) {
    const tags = fields.tags;
    if (!Array.isArray(tags)) must(`apps/${id}/meta/meta.json`, "tags не массив");
    else {
      const seen = new Set();
      let types = 0, themes = 0;
      for (const rawTag of tags) {
        const tag = String(rawTag).trim();
        if (!tag) { must(`apps/${id}/meta/meta.json`, "пустой тег в tags"); continue; }
        if (!TAG_DICT[tag]) { must(`apps/${id}/meta/meta.json`, `тег «${tag}» не из словаря docs/tags.json — расширение словаря отдельное решение`); continue; }
        if (seen.has(tag)) must(`apps/${id}/meta/meta.json`, `дубликат тега «${tag}»`);
        seen.add(tag);
        if (TAG_TYPES.has(tag)) types++;
        if (TAG_THEMES.has(tag)) themes++;
      }
      if (types !== 1) must(`apps/${id}/meta/meta.json`, `тегов типа (kind: "type") — ${types}, должен быть ровно один`);
      if (themes > 2) must(`apps/${id}/meta/meta.json`, `тегов-тем — ${themes}, максимум 2`);
    }
  }
  if ("ai" in fields) {
    const ai = fields.ai;
    if (!Array.isArray(ai)) must(`apps/${id}/meta/meta.json`, "ai не массив (конкретные модели нейросетей — docs/ai.json)");
    else for (const rawName of ai) {
      const name = String(rawName).trim();
      if (!name) { must(`apps/${id}/meta/meta.json`, "пустое значение в ai"); continue; }
      if (AI_DICT && !AI_DICT[name]) must(`apps/${id}/meta/meta.json`, `ai «${name}» не из словаря docs/ai.json`);
    }
  }
  if ("tech" in fields) {
    const tech = fields.tech;
    if (!Array.isArray(tech)) must(`apps/${id}/meta/meta.json`, "tech не массив");
    else for (const rawName of tech) {
      const name = String(rawName).trim();
      if (!name) { must(`apps/${id}/meta/meta.json`, "пустое значение в tech"); continue; }
      if (TECH_DICT && !TECH_DICT[name]) must(`apps/${id}/meta/meta.json`, `tech «${name}» не из словаря docs/tech.json`);
    }
  }

  // Объявленные файлы
  for (const shot of Array.isArray(fields.screenshots) ? fields.screenshots : []) {
    const p = join(metaDir, String(shot));
    if (!existsSync(p)) should(`apps/${id}`, `скриншот «${shot}» объявлен, но не существует`);
    else if (!SHOT_EXT.has(extname(p).toLowerCase())) should(`apps/${id}`, `скриншот «${shot}» не webp/jpg/png`);
    else if (extname(p).toLowerCase() !== ".webp") should(`apps/${id}`, `скриншот «${shot}» не WebP (целевой формат)`);
  }
  const shots = Array.isArray(fields.screenshots) ? fields.screenshots.filter(Boolean) : [];
  if (shots.length > 0 && shots.length < 2) should(`apps/${id}`, `скриншотов ${shots.length} (SHOULD — ровно 2)`);
  if (shots.length === 0 && existsSync(metaDir)) should(`apps/${id}`, "скриншоты не объявлены (SHOULD — 2 шт.)");

  if (typeof fields.icon === "string" && /\.[a-z0-9]{2,4}$/i.test(fields.icon.trim()) && !/^(https?:)?\/\//.test(fields.icon)) {
    const p = join(metaDir, fields.icon.trim());
    if (!existsSync(p)) should(`apps/${id}`, `иконка «${fields.icon}» объявлена, но не существует`);
  }
}

/* --- Отчёт --- */
console.log(`validate: ${registry.length} записей каталога`);
if (warnings.length) {
  console.log(`\nSHOULD-долги (${warnings.length}):`);
  warnings.forEach(w => console.log(`  ⚠ ${w}`));
}
if (errors.length) {
  console.log(`\nMUST-нарушения (${errors.length}):`);
  errors.forEach(e => console.log(`  ✗ ${e}`));
  console.log("\nРезультат: FAIL");
  process.exit(1);
}
console.log("\nРезультат: OK (MUST соблюдён)");
