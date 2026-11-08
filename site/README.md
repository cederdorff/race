# Oversigts-sitet

Kildekoden til **[cederdorff.com/race](https://cederdorff.com/race/)**: et dokumentationssite med opgaver, guides, lektioner og slides fra alle forløb. Bygget med [Astro Starlight](https://starlight.astro.build).

Indholdet skrives ikke her. Det hentes fra de andre repos (`wu-e26a`, `mdu-e25ixd`, `figma-to-react` …), så markdown-filerne kun skal vedligeholdes ét sted.

## Sådan virker det

1. **`sources.yml`** beskriver forløbene. Hvert afsnit peger på markdown-filer i andre repos, enten enkeltvis eller med et mønster som `wu-e26a/opgaver/*.md`. Her skriver du også starter- og løsningslinks til en opgave.
2. **`npm run sync`** (`scripts/sync.mjs`) kloner repoerne uden store filer til `.cache/`, henter markdown og genererer sider i `src/content/docs/`. Relative links og billeder bliver omskrevet. Links mellem filer, der begge ligger på sitet, peger på sitet, og resten peger på GitHub. Scriptet laver også menuen, forløbsoversigterne, slides-siden (PDF'er i `../slides/` + decks fra slide-sites) og repo-siden.
3. **`npm run build`** bygger sitet og kopierer `data/`, `images/`, `slides/` osv. fra roden af repoet med, så gamle URL'er som `cederdorff.com/race/data/users.json` stadig virker.
4. **GitHub Actions** (`.github/workflows/site.yml`) kører sync og build hver nat, ved push til `master` og manuelt fra Actions-fanen.

Nye filer, der matcher et mønster, kommer automatisk med. Nye mapper eller nye repos skal skrives ind i `sources.yml`.

## Lokalt

```bash
cd site
npm install
npm run sync                     # hent indhold (første gang tager ca. 10 sek.)
npm run dev                      # http://localhost:4321/race/
SKIP_STATIC=1 npm run build      # byg uden at kopiere de 1,3 GB statiske filer
```

`npm run sync -- --offline` genererer kun ud fra cachen og springer slide-sites og GitHub API'et over.

## Filer

| Fil | Indhold |
| --- | --- |
| `sources.yml` | Forløb, afsnit, opgaver, guides, slide-sites, PDF-titler og starter-templates |
| `scripts/sync.mjs` | Henter og genererer indhold |
| `scripts/copy-static.mjs` | Kopierer statiske mapper ind i `dist/` |
| `src/content/docs/index.mdx` | Forsiden (den eneste håndskrevne side, resten genereres) |
| `src/components/PageTitle.astro` | Titel med forløb, starter, løsning og kilde |
| `src/styles/custom.css` | Farver og layout |
