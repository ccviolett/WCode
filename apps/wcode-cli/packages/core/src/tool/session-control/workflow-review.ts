import { z } from "zod";
export const workflowReviewInput = z.strictObject({
  sessionIds: z
    .array(z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/))
    .min(1)
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length),
});
