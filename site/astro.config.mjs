// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import fs from 'node:fs';

// Menuen genereres af `npm run sync` ud fra sources.yml.
const sidebarFile = new URL('./src/generated/sidebar.json', import.meta.url);
const sidebar = fs.existsSync(sidebarFile)
	? JSON.parse(fs.readFileSync(sidebarFile, 'utf8'))
	: [{ label: 'Kør npm run sync først', items: [{ label: 'Forside', link: '/' }] }];

export default defineConfig({
	site: 'https://cederdorff.com',
	base: '/race',
	trailingSlash: 'always',
	integrations: [
		starlight({
			title: 'RACE · Undervisning',
			description:
				'Opgaver, guides, lektioner og slides fra Rasmus Cederdorffs (RACE) undervisning på EAAA.',
			defaultLocale: 'root',
			locales: { root: { label: 'Dansk', lang: 'da' } },
			logo: { src: './src/assets/logo.svg', replacesTitle: false },
			favicon: '/favicon.svg',
			social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/cederdorff' }],
			customCss: ['./src/styles/custom.css'],
			expressiveCode: {
				// Sprog, som Shiki ikke kender, farves som et beslægtet sprog.
				shiki: { langAlias: { ejs: 'html', env: 'dotenv', gitignore: 'ini' } },
			},
			components: {
				PageTitle: './src/components/PageTitle.astro',
			},
			head: [
				{
					tag: 'script',
					content: `document.addEventListener('input', (e) => {
	const input = e.target.closest('[data-filter]');
	if (!input) return;
	const q = input.value.trim().toLowerCase();
	document.querySelectorAll(input.dataset.filter).forEach((el) => {
		el.hidden = q !== '' && !el.textContent.toLowerCase().includes(q);
	});
});`,
				},
				{
					// Mermaid indlæses kun på sider med diagrammer.
					tag: 'script',
					attrs: { type: 'module' },
					content: `if (document.querySelector('pre.mermaid')) {
	const { default: mermaid } = await import('https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs');
	const dark = document.documentElement.dataset.theme === 'dark';
	mermaid.initialize({ startOnLoad: false, theme: dark ? 'dark' : 'default' });
	await mermaid.run({ querySelector: 'pre.mermaid' });
}`,
				},
			],
			sidebar,
			pagination: true,
		}),
	],
});
