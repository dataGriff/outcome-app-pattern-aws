/** The object-storage surface the streaming consumer, summariser and read
 * endpoints are written against — the same shape the R2 binding offered, so
 * their logic ported near-verbatim; storage.ts implements it over S3. */
export interface ListedObjects {
  objects: { key: string }[];
  delimitedPrefixes: string[];
  truncated: boolean;
  cursor?: string;
}

export interface StoredObject {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ObjectStorage {
  list(opts: { prefix: string; delimiter?: string; cursor?: string }): Promise<ListedObjects>;
  get(key: string): Promise<StoredObject | null>;
  put(key: string, body: string | Uint8Array | ArrayBuffer, opts?: { contentType?: string }): Promise<void>;
  delete(keys: string[]): Promise<void>;
}

export interface Env {
  OBJECT_STORAGE: ObjectStorage;
  /** Days kept "open" (uncompacted) before a closed day's fragments are
   * merged; default 2. */
  SUMMARISER_OPEN_DAYS?: string;
  /** The summariser Lambda's function name — POST /run/summarise invokes it.
   * Unset locally (run `task summarise` instead). */
  SUMMARISER_FUNCTION?: string;
  /** Cognito identity for the read surface. Set both to gate /products/* and
   * /run/summarise. Unset = open. */
  AUTH_ISSUER?: string;
  AUTH_AUD?: string;
}

/** The CloudEvent shape published by the domain's outbox relay. `data.title`
 * is transport-only user content — the consumer strips it (and never lands
 * emails) before the long-retention analytical layer. */
export interface TodoEvent {
  id: string;
  source: string;
  specversion: "1.0";
  type: string;
  time: string;
  data: {
    todo_id: string;
    user_id: string;
    title: string;
    completed: boolean;
    timestamp: string;
    channel: string;
    is_test: boolean;
  };
}
