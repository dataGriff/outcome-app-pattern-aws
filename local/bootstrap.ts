/** One-shot idempotent bootstrap of the LocalStack resources for `task up`. */
import { DEFAULT_NAMES, ensureResources } from "./resources";

const { eventsTopicArn, operationalQueueUrl } = await ensureResources(DEFAULT_NAMES);
console.log(`resources ready: topic=${eventsTopicArn} queue=${operationalQueueUrl}`);
