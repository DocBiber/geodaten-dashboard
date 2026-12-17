import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUTPUT_FILE = join(ROOT, "data", "laender.json");
const UNDP_URL = "https://hdr.undp.org/sites/default/files/2025_HDR/HDR25_Composite_indices_complete_time_series.csv";
const WORLD_BANK_URL = "https://api.worldbank.org/v2/country/all/indicator";
const FIRST_YEAR = 1990;
const LAST_YEAR = 2025;
const MIN_COUNTRIES = 100;

const hdiNumber = (value) => {
  if (value === undefined || value === null || !String(value).trim() ||
      ["..", "na", "n/a"].includes(String(value).trim().toLowerCase())) return null;
  const number = Number(String(value).replaceAll(",", ""));
  return Number.isFinite(number) ? number : null;
};

export function parseHdiCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"' && !field) {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }
  if (field || row.length) {
    row.push(field);
    if (row.some((cell) => cell.trim())) rows.push(row);
  }
  if (quoted) throw new Error("Die UNDP-CSV enthält ein nicht geschlossenes Textfeld.");

  const headers = rows.shift()?.map((header) => header.trim().replace(/^\uFEFF/, "").toLowerCase());
  const iso3Index = headers?.indexOf("iso3") ?? -1;
  const nameIndex = headers?.indexOf("country") ?? -1;
  const hdiColumns = (headers || []).flatMap((header, index) => {
    const match = /^hdi_(\d{4})$/.exec(header);
    return match ? [{ year: Number(match[1]), index }] : [];
  });
  if (iso3Index < 0 || nameIndex < 0 || !hdiColumns.length) {
    throw new Error("Die UNDP-CSV enthält keine ISO3-, Länder- und HDI-Jahresspalten.");
  }

  const countries = new Map();
  for (const cells of rows) {
    const iso3 = cells[iso3Index]?.trim().toUpperCase();
    const name = cells[nameIndex]?.trim();
    if (!/^[A-Z]{3}$/.test(iso3 || "") || !name) continue;
    let hdi = null;
    let hdiYear = null;
    for (const column of hdiColumns) {
      const value = hdiNumber(cells[column.index]);
      if (column.year >= FIRST_YEAR && column.year <= LAST_YEAR &&
          value !== null && value >= 0 && value <= 1 &&
          (hdiYear === null || column.year > hdiYear)) {
        hdi = value;
        hdiYear = column.year;
      }
    }
    if (hdi !== null) countries.set(iso3, { iso3, name, hdi, hdiYear });
  }
  if (!countries.size) throw new Error("Die UNDP-CSV enthält keine gültigen HDI-Werte.");
  return countries;
}

export function latestWorldBankValues(payload) {
  if (!Array.isArray(payload) || !Array.isArray(payload[1])) {
    throw new Error("Die Antwort der Weltbank enthält keine Indikatorwerte.");
  }
  const countries = new Map();
  for (const item of payload[1]) {
    const iso3 = String(item?.countryiso3code || "").toUpperCase();
    const year = Number(item?.date);
    const value = hdiNumber(item?.value);
    if (!/^[A-Z]{3}$/.test(iso3) || !Number.isInteger(year) ||
        year < FIRST_YEAR || year > LAST_YEAR || value === null) continue;
    const previous = countries.get(iso3);
    if (!previous || year > previous.year) {
      countries.set(iso3, { value, year });
    }
  }
  return countries;
}

export function combineCountryData(hdi, lifeExpectancy, childMortality) {
  return [...hdi.values()]
    .filter(({ iso3 }) => lifeExpectancy.has(iso3) && childMortality.has(iso3))
    .map(({ iso3, name, hdi: hdiValue, hdiYear }) => {
      const life = lifeExpectancy.get(iso3);
      const mortality = childMortality.get(iso3);
      return {
        iso3,
        name,
        hdi: hdiValue,
        hdiYear,
        lifeExpectancy: life.value,
        lifeExpectancyYear: life.year,
        childMortality: mortality.value,
        childMortalityYear: mortality.year
      };
    })
    .sort((left, right) => left.iso3.localeCompare(right.iso3));
}

async function fetchJson(fetcher, url) {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`Daten konnten nicht geladen werden: HTTP ${response.status}`);
  return response.json();
}

export async function buildCountryData({ fetcher = fetch, outputFile = OUTPUT_FILE } = {}) {
  const lifeUrl = `${WORLD_BANK_URL}/SP.DYN.LE00.IN?format=json&per_page=20000&date=${FIRST_YEAR}:${LAST_YEAR}`;
  const mortalityUrl = `${WORLD_BANK_URL}/SH.DYN.MORT?format=json&per_page=20000&date=${FIRST_YEAR}:${LAST_YEAR}`;
  const [hdiResponse, lifePayload, mortalityPayload] = await Promise.all([
    fetcher(UNDP_URL),
    fetchJson(fetcher, lifeUrl),
    fetchJson(fetcher, mortalityUrl)
  ]);
  if (!hdiResponse.ok) {
    throw new Error(`UNDP-Daten konnten nicht geladen werden: HTTP ${hdiResponse.status}`);
  }
  const hdi = parseHdiCsv(await hdiResponse.text());
  const countries = combineCountryData(
    hdi,
    latestWorldBankValues(lifePayload),
    latestWorldBankValues(mortalityPayload)
  );
  if (countries.length < MIN_COUNTRIES) {
    throw new Error(`Zu wenige vollständige Länder: ${countries.length} (mindestens ${MIN_COUNTRIES}).`);
  }

  const output = {
    sources: {
      hdi: {
        name: "UNDP Human Development Report 2025",
        url: UNDP_URL,
        license: "CC BY 3.0 IGO"
      },
      worldBank: {
        name: "World Bank Open Data",
        url: "https://data.worldbank.org/",
        license: "CC BY 4.0",
        indicators: {
          lifeExpectancy: "SP.DYN.LE00.IN",
          childMortality: "SH.DYN.MORT"
        }
      }
    },
    countries
  };
  await writeFile(outputFile, `${JSON.stringify(output, null, 2)}\n`);
  console.log(`${countries.length} Länder nach ${outputFile} geschrieben.`);
  return output;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await buildCountryData();
}
