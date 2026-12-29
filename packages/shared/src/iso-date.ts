import { z } from 'zod';

/** JSON has no date type: dates travel as ISO 8601 strings and become Date objects when parsed. */
export const isoDate = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
