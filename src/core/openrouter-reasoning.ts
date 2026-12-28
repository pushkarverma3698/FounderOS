/**
 * FounderOS: reasoning setting per OpenRouter model
 * =================================================
 * Some free models reason by default, and those tokens count against
 * MODEL_MAX_OUTPUT_TOKENS and the 45 s worker deadline. On 2026-12-28
 * nemotron-3.5-lightning spent the whole 4,096-token cap on nearly every call
 * (~54 s), so CV tailoring and the first funded-startups digest got nothing.
 *
 * The values follow each model's `reasoning` entry in OpenRouter's catalogue
 * (https://openrouter.ai/api/v1/models). A model marked `mandatory` answers 400
 * when reasoning is turned off, so it gets the lowest effort instead. A model
 * not listed here is sent no setting. Add a line when the model changes.
 */

type ReasoningSetting = { readonly enabled: false } | { readonly effort: "low" };

const REASONING_BY_MODEL: Readonly<Record<string, ReasoningSetting>> = {
  "nvidia/nemotron-3.5-lightning:free": { enabled: false },
  "z-ai/glm-5.3:free": { effort: "low" }, // mandatory; its default effort is "max"
};

/** Extra request-body fields for this model, for ChatOpenAI's `modelKwargs`. */
export function openRouterReasoning(model: string): { reasoning?: ReasoningSetting } {
  const reasoning = REASONING_BY_MODEL[model];
  return reasoning ? { reasoning } : {};
}
