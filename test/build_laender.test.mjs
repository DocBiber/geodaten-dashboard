import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCountryData,
  combineCountryData,
  latestWorldBankValues,
  parseHdiCsv
} from "../scripts/build_laender.mjs";

test("liest die jeweils neuesten verfügbaren HDI-Werte aus der UNDP-CSV", () => {
  const hdi = parseHdiCsv([
    "iso3,country,hdi_2021,hdi_2022,hdi_2023",
    'DEU,"Deutschland, Bundesrepublik",0.94,0.95,..',
    "FRA,Frankreich,0.91,0.92,0.93",
    "XXX,Unbekannt,..,..,.."
  ].join("\n"));

  assert.deepEqual(hdi.get("DEU"), {
    iso3: "DEU",
    name: "Deutschland, Bundesrepublik",
    hdi: 0.95,
    hdiYear: 2022
  });
  assert.equal(hdi.get("FRA").hdiYear, 2023);
  assert.equal(hdi.has("XXX"), false);
});

test("verwirft fehlerhafte UNDP-Dateien", () => {
  assert.throws(() => parseHdiCsv("country,name\nA,Land"), /ISO3-.*HDI-Jahresspalten/);
  assert.throws(() => parseHdiCsv('iso3,country,hdi_2023\nDEU,"unvollständig'), /nicht geschlossenes/);
});

test("verwendet je Weltbankindikator das neueste verfügbare Jahr", () => {
  const values = latestWorldBankValues([{}, [
    { countryiso3code: "DEU", date: "2021", value: "80.9" },
    { countryiso3code: "DEU", date: "2023", value: "81.2" },
    { countryiso3code: "DEU", date: "2024", value: null },
    { countryiso3code: "WLD", date: "2025", value: "999" }
  ]]);

  assert.deepEqual(values.get("DEU"), { value: 81.2, year: 2023 });
  assert.deepEqual(values.get("WLD"), { value: 999, year: 2025 });
  assert.throws(() => latestWorldBankValues({}), /keine Indikatorwerte/);
});

test("führt nur Länder mit allen drei Kennzahlen nach ISO3 zusammen", () => {
  const hdi = parseHdiCsv([
    "iso3,country,hdi_2023",
    "DEU,Deutschland,0.95",
    "FRA,Frankreich,0.91"
  ].join("\n"));
  const life = new Map([["DEU", { value: 81, year: 2023 }], ["FRA", { value: 82, year: 2022 }]]);
  const mortality = new Map([["DEU", { value: 4, year: 2023 }]]);

  assert.deepEqual(combineCountryData(hdi, life, mortality), [{
    iso3: "DEU",
    name: "Deutschland",
    hdi: 0.95,
    hdiYear: 2023,
    lifeExpectancy: 81,
    lifeExpectancyYear: 2023,
    childMortality: 4,
    childMortalityYear: 2023
  }]);
});

test("schreibt laender.json und lehnt unvollständige Quellen ab", async () => {
  const directory = await mkdtemp(join(tmpdir(), "laender-test-"));
  const outputFile = join(directory, "laender.json");
  const isoCodes = Array.from({ length: 100 }, (_, index) =>
    `A${String.fromCharCode(65 + Math.floor(index / 26))}${String.fromCharCode(65 + index % 26)}`);
  const csv = [
    "iso3,country,hdi_2022",
    ...isoCodes.map((iso3, index) => `${iso3},Land ${index},0.8`)
  ].join("\n");
  const worldBank = [{}, isoCodes.map((iso3) => ({
    countryiso3code: iso3,
    date: "2022",
    value: "80"
  }))];
  const requestedUrls = [];
  const fetcher = async (url) => {
    requestedUrls.push(url);
    return new Response(url.includes("hdr.undp.org") ? csv : JSON.stringify(worldBank), { status: 200 });
  };

  try {
    const output = await buildCountryData({ fetcher, outputFile });
    assert.equal(output.countries.length, 100);
    assert.equal(JSON.parse(await readFile(outputFile, "utf8")).countries[0].iso3, "AAA");
    assert.ok(requestedUrls.some((url) => url.includes("/SP.DYN.LE00.IN?")));
    assert.ok(requestedUrls.some((url) => url.includes("/SH.DYN.MORT?")));
    await assert.rejects(buildCountryData({
      fetcher: async () => new Response("[]", { status: 200 }),
      outputFile
    }), /keine Indikatorwerte|keine ISO3-/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
