import fc from "fast-check";

// The seed a property test's runs start from. PROPERTY_SEED, read here,
// replays the runs a failure names; without it the seed is random.
const VARIABLE = "PROPERTY_SEED";
const given = process.env[VARIABLE];
if (given !== undefined && !/^-?\d+$/.test(given))
  throw new Error(`${VARIABLE} must be an integer, not “${given}”.`);
const SEED =
  given === undefined ? (Math.random() * 2 ** 32) | 0 : Number(given);

// The seed of batch `batch` of runs: SEED for the first, so the seed a
// failing batch ran from replays it as the first.
const batchSeed = (batch) => (SEED + Math.imul(batch, 0x9e3779b9)) | 0;

// Asserts `property` over `numRuns` runs from batch `batch`'s seed. A
// failure keeps fast-check's report, which names its seed and path, and
// says how to replay it.
export function assertBatch(property, numRuns, batch) {
  const seed = batchSeed(batch);
  const told = (error) => {
    error.message += `\nReplay with ${VARIABLE}=${seed}.`;
    throw error;
  };
  try {
    const ran = fc.assert(property, { numRuns, seed });
    return ran instanceof Promise ? ran.catch(told) : ran;
  } catch (error) {
    told(error);
  }
}

// Why a test fails when `path` was never reached in `batches` batches.
export function unreached(path, batches) {
  const seeds = Array.from({ length: batches }, (_, batch) => batchSeed(batch));
  return (
    `never reached: ${path}, in runs from seeds ${seeds.join(", ")}; ` +
    `replay with ${VARIABLE}=${SEED}`
  );
}
