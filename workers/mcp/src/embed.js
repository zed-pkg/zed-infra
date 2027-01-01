/** Turning text into vectors, on Workers AI. */

/** Vectors of different models cannot be compared, so a change here indexes every package again. */
export const MODEL = "@cf/google/embeddinggemma-2";
/** The size the index `zpkg-packages` was made with. */
export const DIMENSIONS = 768;

async function embed(env, text) {
  const { data } = await env.AI.run(MODEL, { input: [text] });
  const vector = data?.[0]?.embedding;
  if (!Array.isArray(vector) || vector.length !== DIMENSIONS) throw new Error("the model did not return a vector");
  return vector;
}

// The model was trained with these two forms.
export const embedQuery = (env, query) => embed(env, `task: search result | query: ${query}`);
export const embedPackage = (env, title, text) => embed(env, `title: ${title} | text: ${text}`);
