import { makeResolver } from '@forge/resolver';
import { analyseIssue, approveAssignment as approveOwnerAssignment, ownerContext, readPanel } from '../product/panel.js';
import {
  checkExpertiseMap, expertiseContext, normalizePageSize, readExpertiseMap, readTopicDetail, readTopicImpact,
} from '../product/expertise.js';
import { isKorcaAdmin, listSpacesForAdmin, readAdminSettings, readMapSettings, saveAdminSettings } from '../product/adminSettings.js';
import { buildExpertiseMapNow, rebuildExpertiseIndex } from '../product/expertiseIndex.js';

export const handler = makeResolver({
  readOwnerPanel: ({ context }) => {
    const { viewer, issueId } = ownerContext(context);
    return readPanel(viewer, issueId);
  },
  analyseOwner: ({ context }) => {
    const { viewer, issueId } = ownerContext(context);
    return analyseIssue(viewer, issueId);
  },
  approveOwner: ({ context, payload }) => {
    const { viewer, issueId } = ownerContext(context);
    return approveOwnerAssignment(viewer, issueId, { accountId: payload?.accountId, requestId: payload?.requestId });
  },
  readExpertiseMap: ({ context, payload }) => {
    const { viewer, projectKey } = expertiseContext(context);
    return readExpertiseMap(viewer, projectKey, { ...payload, pageSize: normalizePageSize(payload?.pageSize) });
  },
  checkExpertiseMap: ({ context }) => {
    const { viewer, projectKey } = expertiseContext(context);
    return checkExpertiseMap(viewer, projectKey);
  },
  readTopicDetail: ({ context, payload }) => {
    const { viewer, projectKey } = expertiseContext(context);
    return readTopicDetail(viewer, projectKey, payload?.topicKey);
  },
  readTopicImpact: ({ context, payload }) => {
    const { viewer, projectKey } = expertiseContext(context);
    return readTopicImpact(viewer, projectKey, payload?.accountId);
  },
  buildExpertiseMapNow: ({ context }) => {
    const { viewer, projectKey } = expertiseContext(context);
    return buildExpertiseMapNow({ viewer, projectKey });
  },
  readKorcaAdmin: () => isKorcaAdmin(),
  readKorcaSettings: ({ context }) => readAdminSettings(context),
  readKorcaMapSettings: ({ context }) => readMapSettings(context),
  saveKorcaSettings: ({ context, payload }) => saveAdminSettings(context, payload),
  listKorcaSpaces: ({ context }) => listSpacesForAdmin(context),
  rebuildExpertiseIndex: ({ context }) => {
    const { viewer, projectKey } = expertiseContext(context);
    return rebuildExpertiseIndex({ viewer, projectKey });
  },
});
