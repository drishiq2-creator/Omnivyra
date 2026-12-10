/**
 * D-1: the api_idempotency_keys scope of the CSV mapping first-answer cache. A dependency-free leaf, so other modules
 * (the all-scope idempotency purge) can refer to the scope without importing the cache or the model gateway.
 */
export const CSV_MAPPING_FIRST_ANSWER_SCOPE = 'csv_mapping_first_answer';
