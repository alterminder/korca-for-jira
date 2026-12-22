import { handler } from './resolvers/index.js';
import { consumeAnalysisJob, enqueueAnalysisJob, onIssueCreatedWith, onIssueResolved } from './product/handlers.js';
import { consumeExpertiseScan } from './product/expertise.js';
import {
  indexCreatedIssueFromTrigger,
  onAppLifecycleTrigger,
  onIssueDeletedTrigger,
  onIssueIndexUpdatedTrigger,
  runScheduledIndexTick,
} from './product/expertiseIndex.js';
import { rovoFindExperts, rovoSuggestOwner } from './product/rovo.js';

export async function onIssueCreated(event, context) {
  const indexed = await indexCreatedIssueFromTrigger(event, context, {
    log: (details) => console.log('KORCA_INDEX_CREATED', JSON.stringify(details)),
  });
  const analysis = await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, event, context);
  if (indexed?._retry === true) return indexed;
  return analysis;
}

export async function onIssueIndexUpdated(event, context) {
  return onIssueIndexUpdatedTrigger(event, context, {
    log: (details) => console.log('KORCA_INDEX_EVENT', JSON.stringify(details)),
  });
}

export async function onIssueDeleted(event, context) {
  return onIssueDeletedTrigger(event, context, {
    log: (details) => console.log('KORCA_INDEX_EVENT', JSON.stringify(details)),
  });
}

export async function onHourlyIndexTick() {
  return runScheduledIndexTick({
    log: (details) => console.log('KORCA_INDEX_TICK', JSON.stringify(details)),
  });
}

export async function onAppLifecycle(event, context) {
  return onAppLifecycleTrigger(event, context, {
    log: (details) => console.log('KORCA_INDEX_LIFECYCLE', JSON.stringify(details)),
  });
}

export { handler, rovoSuggestOwner, rovoFindExperts, consumeAnalysisJob, consumeExpertiseScan, onIssueResolved };
