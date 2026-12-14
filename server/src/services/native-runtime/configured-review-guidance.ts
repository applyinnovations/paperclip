export const configuredReviewGuidance =
  'Do not use "needs_review" or an attentionRequest to enter the configured review stage. ' +
  'When the implementation and checks are ready for review, even if an open PR awaits review or merge, ' +
  'call paperclip_finish with reportedWorkDisposition: "done", completionClaim.objectiveSatisfied: true, ' +
  'all criteria marked "satisfied", no blocking remainingWork, and attentionRequests: []. ' +
  'Paperclip then starts the configured review stage (in_review).';
