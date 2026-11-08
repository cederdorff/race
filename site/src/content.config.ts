import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { docsLoader } from '@astrojs/starlight/loaders';
import { docsSchema } from '@astrojs/starlight/schema';

const link = z.object({ label: z.string(), url: z.string().optional() });

export const collections = {
	docs: defineCollection({
		loader: docsLoader(),
		schema: docsSchema({
			extend: z.object({
				/** Hvor siden kommer fra på GitHub (sættes af scripts/sync.mjs). */
				source: z.object({ repo: z.string(), path: z.string(), url: z.string() }).optional(),
				/** Forløb og sektion, vises over titlen. */
				context: z.string().optional(),
				note: z.string().optional(),
				starter: z.array(link).optional(),
				solution: z.array(link).optional(),
				/** Løsningsforslag står i selve opgaven. */
				inline: z.boolean().optional(),
			}),
		}),
	}),
};
