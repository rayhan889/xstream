import z from "zod";

export const DAY_MS = 86_400_000;

const isCalendarDate = (value: string): boolean => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
};

const utcDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format")
  .refine(isCalendarDate, "Date is not a valid calendar date")
  .transform((value) => new Date(`${value}T00:00:00Z`));

export const StreamSchema = z
  .object({
    keywords: z.string().min(1, "Keywords cannot be empty"),
    lang: z.string().optional(),
    authToken: z
      .string()
      .min(1, "Auth token is required (--auth-token or AUTH_TOKEN)"),
    headless: z.boolean().default(true),
    interval: z.coerce
      .number()
      .min(2, "Interval must be at least 2 seconds")
      .default(5),
    max: z.coerce.number().int().positive().optional(),
    output: z.string().default("stdout"),
    since: utcDate.optional(),
    until: utcDate
      .transform((date) => new Date(date.getTime() + DAY_MS))
      .optional(),
  })
  .superRefine(({ since, until }, ctx) => {
    if (since && since.getTime() > Date.now()) {
      ctx.addIssue({
        code: "custom",
        message: "--since cannot be in the future",
      });
    }
    if (since && until && since.getTime() >= until.getTime()) {
      ctx.addIssue({
        code: "custom",
        message: "--since must not be after --until",
      });
    }
  });

export type StreamConfig = z.infer<typeof StreamSchema>;
